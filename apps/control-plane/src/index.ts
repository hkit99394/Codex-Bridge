import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { BadRequestError, ControlPlaneError, RuntimeManager } from "./runtime-manager.js";
import { FileStateStore } from "./store.js";

const host = process.env.CODEX_BRIDGE_HOST ?? "127.0.0.1";
const port = Number(process.env.CODEX_BRIDGE_PORT ?? "8787");
const statePath = resolve(
  process.env.CODEX_BRIDGE_STATE_PATH ?? ".tmp/codex-bridge/control-plane-state.json",
);
const codexCommand = process.env.CODEX_BRIDGE_CODEX_COMMAND;

async function main(): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  const store = new FileStateStore(statePath);
  await store.load();

  const runtime = new RuntimeManager(store, {
    codexCommand,
  });
  await runtime.initialize();

  const server = createServer(async (request, response) => {
    try {
      await routeRequest(request, response, runtime);
    } catch (error) {
      sendJson(response, statusCodeForError(error), {
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof ControlPlaneError && error.code ? { code: error.code } : {}),
      });
    }
  });

  server.listen(port, host, () => {
    process.stdout.write(
      `CodexBridge control-plane listening on http://${host}:${port}\nState: ${statePath}\n`,
    );
  });
}

async function routeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: RuntimeManager,
): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const path = url.pathname;

  if (request.method === "GET" && path === "/health") {
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === "GET" && path === "/state") {
    sendJson(response, 200, runtime.listState());
    return;
  }

  if (request.method === "GET" && path === "/projects") {
    sendJson(response, 200, runtime.listState().projects);
    return;
  }

  if (request.method === "GET" && path === "/sessions") {
    sendJson(response, 200, runtime.listState().sessions);
    return;
  }

  if (request.method === "GET" && /^\/sessions\/[^/]+$/.test(path)) {
    const sessionId = path.split("/")[2];
    const state = runtime.listState();
    const session = state.sessions.find((entry) => entry.id === sessionId);
    if (!session) {
      sendJson(response, 404, { error: `Unknown session: ${sessionId}` });
      return;
    }

    sendJson(response, 200, {
      session,
      turns: state.turns.filter((entry) => entry.sessionId === sessionId),
      approvals: state.approvals.filter((entry) => entry.sessionId === sessionId),
    });
    return;
  }

  if (request.method === "GET" && /^\/sessions\/[^/]+\/events$/.test(path)) {
    const sessionId = path.split("/")[2];
    sendJson(
      response,
      200,
      runtime.listState().events.filter((entry) => entry.sessionId === sessionId),
    );
    return;
  }

  if (request.method === "GET" && path === "/approvals") {
    const status = url.searchParams.get("status");
    const approvals = runtime.listState().approvals.filter((entry) =>
      status ? entry.status === status : true,
    );
    sendJson(response, 200, approvals);
    return;
  }

  if (request.method === "POST" && path === "/projects") {
    const body = await readJsonBody(request);
    const project = await runtime.createProject({
      id: stringOrUndefined(body.id),
      name: requiredString(body.name, "name"),
      rootPath: requiredString(body.rootPath, "rootPath"),
    });
    sendJson(response, 201, project);
    return;
  }

  if (request.method === "POST" && path === "/sessions") {
    const body = await readJsonBody(request);
    const result = await runtime.createSession({
      projectId: requiredString(body.projectId, "projectId"),
      title: stringOrUndefined(body.title),
      prompt: requiredString(body.prompt, "prompt"),
      idempotencyKey: stringOrUndefined(body.idempotencyKey),
    });
    sendJson(response, 201, result);
    return;
  }

  if (request.method === "POST" && /^\/sessions\/[^/]+\/turns$/.test(path)) {
    const sessionId = path.split("/")[2];
    const body = await readJsonBody(request);
    const result = await runtime.appendTurn({
      sessionId,
      prompt: requiredString(body.prompt, "prompt"),
      idempotencyKey: stringOrUndefined(body.idempotencyKey),
    });
    sendJson(response, 201, result);
    return;
  }

  if (request.method === "POST" && /^\/approvals\/[^/]+\/resolve$/.test(path)) {
    const approvalId = path.split("/")[2];
    const body = await readJsonBody(request);
    const approval = await runtime.resolveApproval({
      approvalId,
      resolution: requiredResolution(body.resolution),
    });
    sendJson(response, 200, approval);
    return;
  }

  sendJson(response, 404, {
    error: `Unknown route: ${request.method} ${path}`,
  });
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }

  if (chunks.length === 0) {
    return {};
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  response.statusCode = statusCode;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(JSON.stringify(payload, null, 2));
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new BadRequestError(`Expected non-empty string for ${field}`);
  }

  return value;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requiredResolution(value: unknown): "approve-once" | "approve-session" | "deny" | "cancel" {
  if (
    value === "approve-once" ||
    value === "approve-session" ||
    value === "deny" ||
    value === "cancel"
  ) {
    return value;
  }

  throw new BadRequestError("Expected resolution to be approve-once, approve-session, deny, or cancel");
}

function statusCodeForError(error: unknown): number {
  if (error instanceof ControlPlaneError) {
    return error.statusCode;
  }

  if (error instanceof SyntaxError) {
    return 400;
  }

  return 500;
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
