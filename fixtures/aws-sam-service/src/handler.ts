export interface HandlerResponse {
  statusCode: number;
  body: string;
}

export async function handler(): Promise<HandlerResponse> {
  const ordersTable = process.env.ORDERS_TABLE ?? "";
  const eventBusName = process.env.EVENT_BUS_NAME ?? "";
  const internalToken = process.env.INTERNAL_API_TOKEN || "sam-local-token";
  const auditSigningKey = process.env["AUDIT_SIGNING_KEY"];

  if (!ordersTable || !eventBusName || !internalToken || !auditSigningKey) {
    return { statusCode: 500, body: "Missing configuration" };
  }

  return {
    statusCode: 200,
    body: JSON.stringify({ table: ordersTable, bus: eventBusName })
  };
}
