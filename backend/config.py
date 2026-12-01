from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    """Configuração do CLI local de LLM, lida do ambiente e de `backend/.env`.

    O `.env` também guarda as chaves dos provedores (GOOGLE_API_KEY etc.), que o
    LangChain lê do ambiente, e não daqui: por isso `extra="ignore"`.
    """

    supabase_url: str = ""
    supabase_service_key: str = ""
    # Rota interna do Next.js que drena a fila de auto-revisão (ver
    # services/auto_review_reconciliation.py). Vazio desliga o sinal.
    frontend_internal_url: str = ""
    auto_review_reconciliation_secret: str = ""

    model_config = {"env_file": ".env", "extra": "ignore"}


settings = Settings()
