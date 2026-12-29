"""Central settings, loaded from environment (docker-compose passes .env)."""
from functools import lru_cache
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # Which API the chat/embedding/speech calls go to:
    #   "openai" — any OpenAI-compatible endpoint (api.openai.com, or a gateway
    #              such as LiteLLM/OpenRouter) addressed by model name.
    #   "azure"  — Azure OpenAI, addressed by deployment name.
    llm_provider: str = "azure"

    # OpenAI / OpenAI-compatible
    openai_api_key: str = ""
    openai_base_url: str = "https://api.openai.com/v1"
    openai_model: str = "gpt-4o"
    openai_fast_model: str = "gpt-4o-mini"
    openai_embedding_model: str = "text-embedding-3-small"
    openai_whisper_model: str = "whisper-1"

    # Azure OpenAI
    azure_openai_api_key: str = ""
    azure_openai_endpoint: str = ""
    azure_openai_api_version: str = "2025-04-01-preview"
    azure_openai_deployment_name: str = "Dreams-AI"
    # Cheap/fast deployment for side tasks (query rewriting, titles)
    azure_openai_fast_deployment_name: str = "gpt-4o"
    azure_openai_embedding_deployment_name: str = "text-embedding-3-small"
    # Speech-to-text for voice search
    azure_openai_whisper_deployment_name: str = "whisper"
    azure_openai_whisper_api_version: str = "2024-06-01"

    # ── Resolved names ──────────────────────────────────────────────────────
    # Call sites ask for "the chat model" and get whichever name the active
    # provider understands, so no caller has to branch on the provider.

    @property
    def is_openai(self) -> bool:
        return self.llm_provider.strip().lower() == "openai"

    @property
    def chat_model(self) -> str:
        return self.openai_model if self.is_openai else self.azure_openai_deployment_name

    @property
    def fast_model(self) -> str:
        return (
            self.openai_fast_model
            if self.is_openai
            else self.azure_openai_fast_deployment_name
        )

    @property
    def embedding_model(self) -> str:
        return (
            self.openai_embedding_model
            if self.is_openai
            else self.azure_openai_embedding_deployment_name
        )

    @property
    def whisper_model(self) -> str:
        return (
            self.openai_whisper_model
            if self.is_openai
            else self.azure_openai_whisper_deployment_name
        )

    @property
    def llm_api_key(self) -> str:
        return self.openai_api_key if self.is_openai else self.azure_openai_api_key

    @property
    def llm_endpoint(self) -> str:
        return self.openai_base_url if self.is_openai else self.azure_openai_endpoint

    # Embeddings: "azure" (remote, via llm_provider) or "local" (fastembed, CPU)
    embedding_provider: str = "local"
    local_embedding_model: str = "BAAI/bge-small-en-v1.5"
    embedding_dim: int = 384

    # Postgres
    database_url: str = "postgresql://tamil:tamil_dev_pw@db:5432/tamil"

    # Web search
    web_search_provider: str = "searxng"
    searxng_url: str = "http://searxng:8080"
    tavily_api_key: str = ""
    brave_api_key: str = ""

    # Chunking
    chunk_tokens: int = 512
    chunk_overlap: int = 64

    # Retrieval
    retrieve_vector_k: int = 40
    retrieve_fts_k: int = 40
    retrieve_final_k: int = 8
    rrf_k: int = 60
    mmr_lambda: float = 0.65
    # Both of these spend an LLM round trip to improve retrieval. They are
    # worth it against a capable model and actively harmful against a weak
    # one, which paraphrases a query into noise and ranks passages at random
    # — so they are switchable rather than assumed.
    query_expansion_enabled: bool = True
    rerank_enabled: bool = True
    rerank_model_deployment: str = "gpt-4o"
    hnsw_ef_search: int = 100

    # Crawler
    crawl_max_pages: int = 200
    crawl_max_depth: int = 3
    crawl_concurrency: int = 8
    crawl_user_agent: str = "TamilRAG/1.0"

    # Limits
    max_upload_mb: int = 50
    embed_batch_size: int = 64
    embed_concurrency: int = 4


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
