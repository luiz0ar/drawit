use axum::{
    extract::{Multipart, Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use tracing::{error, info};

use crate::{dto::AssetUploadResponse, error::AppError, services::Claims, AppState};

const MAX_IMAGE_SIZE_BYTES: usize = 10 * 1024 * 1024; // 10 MB

fn is_allowed_mime_type(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/jpg" | "image/webp" | "image/gif" | "image/svg+xml"
    )
}

fn mime_to_extension(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/svg+xml" => "svg",
        _ => "bin",
    }
}

/// Uploads an image asset to Cloudflare R2 object storage
pub async fn upload_asset(
    State(state): State<AppState>,
    Extension(claims): Extension<Claims>,
    mut multipart: Multipart,
) -> Result<impl IntoResponse, AppError> {
    let mut uploaded_file = None;

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(format!("Failed to parse multipart field: {e}")))?
    {
        let field_name = field.name().unwrap_or_default().to_string();
        if field_name == "file" || field_name == "image" || uploaded_file.is_none() {
            let content_type = field
                .content_type()
                .unwrap_or("application/octet-stream")
                .to_string();

            let file_name = field.file_name().unwrap_or("image.png").to_string();

            let data = field
                .bytes()
                .await
                .map_err(|e| AppError::BadRequest(format!("Failed to read file bytes: {e}")))?;

            uploaded_file = Some((file_name, content_type, data));
            if field_name == "file" {
                break;
            }
        }
    }

    let (original_filename, mut content_type, data) = uploaded_file.ok_or_else(|| {
        AppError::BadRequest("No file field provided in multipart form data".to_string())
    })?;

    if data.is_empty() {
        return Err(AppError::BadRequest("Uploaded file is empty".to_string()));
    }

    if data.len() > MAX_IMAGE_SIZE_BYTES {
        return Err(AppError::BadRequest(format!(
            "File size exceeds 10MB maximum limit (received {} bytes)",
            data.len()
        )));
    }

    // Sniff / adjust mime type if generic or based on filename
    if content_type == "application/octet-stream" || !is_allowed_mime_type(&content_type) {
        let lower_name = original_filename.to_lowercase();
        if lower_name.ends_with(".png") {
            content_type = "image/png".to_string();
        } else if lower_name.ends_with(".jpg") || lower_name.ends_with(".jpeg") {
            content_type = "image/jpeg".to_string();
        } else if lower_name.ends_with(".webp") {
            content_type = "image/webp".to_string();
        } else if lower_name.ends_with(".gif") {
            content_type = "image/gif".to_string();
        } else if lower_name.ends_with(".svg") {
            content_type = "image/svg+xml".to_string();
        }
    }

    if !is_allowed_mime_type(&content_type) {
        return Err(AppError::BadRequest(format!(
            "Unsupported file type '{}'. Only PNG, JPEG, WebP, GIF, and SVG images are allowed.",
            content_type
        )));
    }

    let ext = mime_to_extension(&content_type);
    let asset_id = format!("ast_{}", uuid::Uuid::new_v4().simple());
    let key = format!("{}.{}", asset_id, ext);

    info!(
        "User '{}' uploading asset '{}' ({} bytes, mime: {})",
        claims.sub,
        key,
        data.len(),
        content_type
    );

    state
        .storage
        .put_object(&key, data.to_vec(), &content_type)
        .await
        .map_err(|e| {
            error!("Failed to store asset '{}' in R2: {}", key, e);
            AppError::Internal(format!("Failed to persist asset to storage: {e}"))
        })?;

    let response = AssetUploadResponse {
        id: asset_id,
        key: key.clone(),
        url: format!("/api/assets/{}", key),
        mime_type: content_type,
        size: data.len(),
    };

    Ok((StatusCode::CREATED, Json(response)))
}

/// Retrieves an image asset from Cloudflare R2 storage
pub async fn get_asset(
    State(state): State<AppState>,
    Path(key): Path<String>,
) -> Result<Response, AppError> {
    // Sanitize key against directory traversal
    if key.contains("..") || key.contains('/') || key.contains('\\') {
        return Err(AppError::BadRequest("Invalid asset key".to_string()));
    }

    let object = state.storage.get_object(&key).await.map_err(|e| match e {
        crate::services::storage::StorageError::NotFound(_) => {
            AppError::NotFound(format!("Asset '{key}' not found"))
        }
        other => {
            error!("Failed to read asset '{}': {}", key, other);
            AppError::Internal(format!("Failed to retrieve asset: {other}"))
        }
    })?;

    let mut headers = HeaderMap::new();
    if let Ok(val) = HeaderValue::from_str(&object.content_type) {
        headers.insert(header::CONTENT_TYPE, val);
    } else {
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
    }

    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );

    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(object.size));

    Ok((StatusCode::OK, headers, object.data).into_response())
}
