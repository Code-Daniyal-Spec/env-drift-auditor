export interface WorkerConfig {
  queueBrokerUrl: string;
  workerApiKey: string;
  concurrency: number;
  metricsToken: string;
  slackAlertWebhook: string;
}

export function loadWorkerConfig(): WorkerConfig {
  const queueBrokerUrl = process.env.QUEUE_BROKER_URL ?? "";
  const workerApiKey = process.env["WORKER_API_KEY"] || "local-dev-api-key";
  const concurrency = Number(process.env.WORKER_CONCURRENCY || "4");
  const metricsToken = import.meta.env.VITE_METRICS_TOKEN || "dev-metrics-token";
  const slackAlertWebhook = process.env.SLACK_ALERT_WEBHOOK ?? "";

  return {
    queueBrokerUrl,
    workerApiKey,
    concurrency,
    metricsToken,
    slackAlertWebhook
  };
}
