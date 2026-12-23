import os


def get_billing_config() -> dict[str, str]:
    queue_url = os.environ["BILLING_QUEUE_URL"]
    tax_api_key = os.getenv("TAX_PROVIDER_KEY", "test-tax-key")
    return {
        "queue_url": queue_url,
        "tax_api_key": tax_api_key,
    }
