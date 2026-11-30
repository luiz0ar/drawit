use axum::{
    body::Body,
    http::{header, Request, StatusCode},
};
use drawit_api::{
    create_router,
    services::{
        mailer::MockMailer,
        mq::MockPublisher,
        storage::{InMemoryStorageService, StorageService},
        verification_service::VerificationService,
    },
    AppConfig, AppState,
};
use http_body_util::BodyExt;
use mongodb::Client;
use std::sync::Arc;
use tower::ServiceExt;

async fn setup_test_app() -> (axum::Router, Arc<InMemoryStorageService>) {
    let mut config = AppConfig::from_env();
    config.env = "test".to_string();
    config.frontend_origin = "http://localhost:3000".to_string();
    let config = Arc::new(config);

    let mongo_client = Client::with_uri_str(&config.mongo_url)
        .await
        .expect("Failed to create mongo client");
    let db = mongo_client.database("drawit_test");

    let publisher = Arc::new(MockPublisher::default());
    let mailer = Arc::new(MockMailer::default());
    let verification_service = Arc::new(VerificationService::new(&db, publisher.clone(), 24, 90));
    let storage = Arc::new(InMemoryStorageService::new());

    let state = AppState {
        db,
        config,
        publisher,
        verification_service,
        mailer,
        storage: storage.clone(),
    };

    let router = create_router(state);
    (router, storage)
}

#[tokio::test]
async fn test_in_memory_storage_put_and_get() {
    let storage = InMemoryStorageService::new();
    let key = "test_image.png";
    let data = b"fake-png-binary-data".to_vec();

    let stored_key = storage
        .put_object(key, data.clone(), "image/png")
        .await
        .expect("Put object should succeed");
    assert_eq!(stored_key, key);

    let retrieved = storage
        .get_object(key)
        .await
        .expect("Get object should succeed");
    assert_eq!(retrieved.key, key);
    assert_eq!(retrieved.data, data);
    assert_eq!(retrieved.content_type, "image/png");
    assert_eq!(retrieved.size, data.len());

    storage
        .delete_object(key)
        .await
        .expect("Delete should succeed");

    let after_delete = storage.get_object(key).await;
    assert!(after_delete.is_err());
}

#[tokio::test]
async fn test_get_asset_success() {
    let (app, storage) = setup_test_app().await;

    let key = "ast_sample_123.png";
    let img_data = b"\x89PNG\r\n\x1a\nfake_content".to_vec();
    storage
        .put_object(key, img_data.clone(), "image/png")
        .await
        .unwrap();

    let request = Request::builder()
        .uri(format!("/assets/{key}"))
        .method("GET")
        .body(Body::empty())
        .unwrap();

    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);

    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .unwrap()
        .to_str()
        .unwrap();
    assert_eq!(content_type, "image/png");

    let cache_control = response
        .headers()
        .get(header::CACHE_CONTROL)
        .unwrap()
        .to_str()
        .unwrap();
    assert!(cache_control.contains("immutable"));
    assert!(cache_control.contains("max-age=31536000"));

    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(body.to_vec(), img_data);
}

#[tokio::test]
async fn test_get_asset_not_found() {
    let (app, _) = setup_test_app().await;

    let request = Request::builder()
        .uri("/assets/non_existent_asset.png")
        .method("GET")
        .body(Body::empty())
        .unwrap();

    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .unwrap()
        .to_str()
        .unwrap();
    assert_eq!(content_type, "application/problem+json");
}

#[tokio::test]
async fn test_get_asset_path_traversal_rejected() {
    let (app, _) = setup_test_app().await;

    let request = Request::builder()
        .uri("/assets/..%2F..%2Fetc%2Fpasswd")
        .method("GET")
        .body(Body::empty())
        .unwrap();

    let response = app.oneshot(request).await.unwrap();
    assert!(
        response.status() == StatusCode::BAD_REQUEST || response.status() == StatusCode::NOT_FOUND
    );
}
