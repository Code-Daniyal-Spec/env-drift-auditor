import os


def get_db_settings() -> dict[str, str]:
    database_url = os.environ["DATABASE_URL"]
    db_pass = os.getenv("DB_PASS", "admin123")
    pool_size = os.environ.get("DB_POOL_SIZE", "10")

    return {
        "database_url": database_url,
        "db_pass": db_pass,
        "pool_size": pool_size,
    }
