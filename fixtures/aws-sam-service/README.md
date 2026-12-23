# AWS SAM Service Fixture

Serverless order and billing service fixture for `env-drift-auditor` testing.

## Environment Variables

| Variable | Description |
| --- | --- |
| `ORDERS_TABLE` | DynamoDB orders table name |
| `EVENT_BUS_NAME` | EventBridge bus name |
| `BILLING_QUEUE_URL` | SQS billing queue URL |
| `DEPLOY_STAGE` | Target deployment stage |
