import os


def get_app_config() -> dict[str, str]:
    port = os.getenv("PORT", "8000")
    jwt_secret = os.getenv("JWT_SECRET", "dev-jwt-secret")
    stripe_webhook = os.environ.get("STRIPE_WEBHOOK_SECRET")
    redis_host = os.environ.get("REDIS_HOST", "localhost")

    return {
        "port": port,
        "jwt_secret": jwt_secret,
        "stripe_webhook": stripe_webhook or "",
        "redis_host": redis_host,
    }
