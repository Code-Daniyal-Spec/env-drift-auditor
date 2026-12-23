export function getQueueOptions(): { region: string; logLevel: string } {
  const region = process.env.AWS_REGION || "us-east-1";
  const logLevel = process.env.LOG_LEVEL ?? "info";

  return {
    region,
    logLevel
  };
}
