use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AssetUploadResponse {
    pub id: String,
    pub key: String,
    pub url: String,
    pub mime_type: String,
    pub size: usize,
}
