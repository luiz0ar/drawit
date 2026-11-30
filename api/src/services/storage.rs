use async_trait::async_trait;
use aws_sdk_s3::primitives::ByteStream;
use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
};
use thiserror::Error;
use tracing::{error, info};

use crate::config::AppConfig;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("Asset not found: {0}")]
    NotFound(String),

    #[error("Storage upload failed: {0}")]
    UploadFailed(String),

    #[error("Storage download failed: {0}")]
    DownloadFailed(String),

    #[error("Storage delete failed: {0}")]
    DeleteFailed(String),

    #[error("Storage configuration error: {0}")]
    ConfigurationError(String),
}

#[derive(Clone, Debug)]
pub struct StorageObject {
    pub key: String,
    pub data: Vec<u8>,
    pub content_type: String,
    pub size: usize,
}

#[async_trait]
pub trait StorageService: Send + Sync {
    async fn put_object(
        &self,
        key: &str,
        data: Vec<u8>,
        content_type: &str,
    ) -> Result<String, StorageError>;

    async fn get_object(&self, key: &str) -> Result<StorageObject, StorageError>;

    async fn delete_object(&self, key: &str) -> Result<(), StorageError>;
}

/// Cloudflare R2 object storage implementation backed by official AWS S3 SDK
pub struct R2StorageService {
    client: aws_sdk_s3::Client,
    bucket_name: String,
}

impl R2StorageService {
    pub fn new(config: &AppConfig) -> Result<Self, StorageError> {
        if config.cloudflare_account_id.is_empty()
            || config.aws_access_key_id.is_empty()
            || config.aws_secret_access_key.is_empty()
        {
            return Err(StorageError::ConfigurationError(
                "Missing Cloudflare R2 credentials (CLOUDFLARE_ACCOUNT_ID, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY)".to_string(),
            ));
        }

        let endpoint_url = format!(
            "https://{}.r2.cloudflarestorage.com",
            config.cloudflare_account_id
        );

        info!(
            "Initializing Cloudflare R2 Storage client for bucket '{}' at endpoint '{}'",
            config.aws_bucket_name, endpoint_url
        );

        let credentials = aws_sdk_s3::config::Credentials::new(
            config.aws_access_key_id.clone(),
            config.aws_secret_access_key.clone(),
            None,
            None,
            "cloudflare_r2",
        );

        let s3_config = aws_sdk_s3::config::Builder::new()
            .endpoint_url(endpoint_url)
            .region(aws_sdk_s3::config::Region::new("auto"))
            .credentials_provider(credentials)
            .force_path_style(true)
            .build();

        let client = aws_sdk_s3::Client::from_conf(s3_config);

        Ok(Self {
            client,
            bucket_name: config.aws_bucket_name.clone(),
        })
    }
}

#[async_trait]
impl StorageService for R2StorageService {
    async fn put_object(
        &self,
        key: &str,
        data: Vec<u8>,
        content_type: &str,
    ) -> Result<String, StorageError> {
        let body = ByteStream::from(data);

        self.client
            .put_object()
            .bucket(&self.bucket_name)
            .key(key)
            .content_type(content_type)
            .body(body)
            .send()
            .await
            .map_err(|e| {
                error!("Cloudflare R2 put_object error for key '{}': {}", key, e);
                StorageError::UploadFailed(e.to_string())
            })?;

        Ok(key.to_string())
    }

    async fn get_object(&self, key: &str) -> Result<StorageObject, StorageError> {
        let res = self
            .client
            .get_object()
            .bucket(&self.bucket_name)
            .key(key)
            .send()
            .await
            .map_err(|e| {
                let err_msg = e.to_string();
                if err_msg.contains("NoSuchKey") || err_msg.contains("NotFound") {
                    StorageError::NotFound(key.to_string())
                } else {
                    error!("Cloudflare R2 get_object error for key '{}': {}", key, e);
                    StorageError::DownloadFailed(err_msg)
                }
            })?;

        let content_type = res
            .content_type()
            .unwrap_or("application/octet-stream")
            .to_string();

        let bytes = res
            .body
            .collect()
            .await
            .map_err(|e| StorageError::DownloadFailed(e.to_string()))?
            .into_bytes()
            .to_vec();

        let size = bytes.len();

        Ok(StorageObject {
            key: key.to_string(),
            data: bytes,
            content_type,
            size,
        })
    }

    async fn delete_object(&self, key: &str) -> Result<(), StorageError> {
        self.client
            .delete_object()
            .bucket(&self.bucket_name)
            .key(key)
            .send()
            .await
            .map_err(|e| {
                error!("Cloudflare R2 delete_object error for key '{}': {}", key, e);
                StorageError::DeleteFailed(e.to_string())
            })?;

        Ok(())
    }
}

/// In-memory storage implementation for deterministic and isolated tests
#[derive(Default, Clone)]
pub struct InMemoryStorageService {
    objects: Arc<RwLock<HashMap<String, StorageObject>>>,
}

impl InMemoryStorageService {
    pub fn new() -> Self {
        Self {
            objects: Arc::new(RwLock::new(HashMap::new())),
        }
    }
}

#[async_trait]
impl StorageService for InMemoryStorageService {
    async fn put_object(
        &self,
        key: &str,
        data: Vec<u8>,
        content_type: &str,
    ) -> Result<String, StorageError> {
        let size = data.len();
        let obj = StorageObject {
            key: key.to_string(),
            data,
            content_type: content_type.to_string(),
            size,
        };
        let mut map = self.objects.write().unwrap();
        map.insert(key.to_string(), obj);
        Ok(key.to_string())
    }

    async fn get_object(&self, key: &str) -> Result<StorageObject, StorageError> {
        let map = self.objects.read().unwrap();
        map.get(key)
            .cloned()
            .ok_or_else(|| StorageError::NotFound(key.to_string()))
    }

    async fn delete_object(&self, key: &str) -> Result<(), StorageError> {
        let mut map = self.objects.write().unwrap();
        map.remove(key);
        Ok(())
    }
}
