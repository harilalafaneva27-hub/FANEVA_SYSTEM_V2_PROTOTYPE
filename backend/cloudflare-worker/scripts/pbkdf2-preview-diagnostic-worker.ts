import {
  derivePasswordVerifier,
  generatePasswordSalt,
  PASSWORD_PBKDF2_ITERATIONS,
  PASSWORD_PBKDF2_LEGACY_ITERATIONS,
} from "../src/owner-bootstrap";

interface Env {
  DIAGNOSTIC_TOKEN: string;
}

const ITERATIONS = [
  PASSWORD_PBKDF2_ITERATIONS,
  PASSWORD_PBKDF2_LEGACY_ITERATIONS,
] as const;

function isAuthorized(request: Request, env: Env): boolean {
  return Boolean(env.DIAGNOSTIC_TOKEN) &&
    request.headers.get("authorization") === `Bearer ${env.DIAGNOSTIC_TOKEN}`;
}

function failureStage(error: unknown): string {
  if (!(error instanceof Error)) return "PASSWORD_KDF_UNKNOWN_FAILED";
  if (
    error.message === "PASSWORD_KDF_IMPORT_FAILED" ||
    error.message === "PASSWORD_KDF_DERIVE_FAILED"
  ) return error.message;
  return "PASSWORD_KDF_UNKNOWN_FAILED";
}

function randomHexPassword(): { password: string; bytes: Uint8Array } {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const password = [...bytes]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
  return { password, bytes };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;

    if (!isAuthorized(request, env)) {
      return Response.json({ ok: false, stage: "UNAUTHORIZED" }, { status: 401 });
    }

    if (path === "/health" && request.method === "GET") {
      return Response.json({
        ok: true,
        diagnostic: "PBKDF2_BACKEND_IMPLEMENTATION",
        d1Configured: false,
        kdfExecuted: false,
      });
    }

    if (path !== "/run" || request.method !== "POST") {
      return Response.json({ ok: false, stage: "NOT_FOUND" }, { status: 404 });
    }

    if (request.body !== null) {
      return Response.json(
        { ok: false, stage: "REQUEST_BODY_FORBIDDEN" },
        { status: 400 },
      );
    }

    const { password, bytes } = randomHexPassword();
    const results: Array<{ iterations: number; ok: boolean; stage: string }> = [];

    try {
      for (const iterations of ITERATIONS) {
        const salt = generatePasswordSalt();
        try {
          const verifier = await derivePasswordVerifier(password, salt, iterations);
          const valid = /^[a-f0-9]{64}$/.test(verifier);
          results.push({
            iterations,
            ok: valid,
            stage: valid ? "DERIVE_PASS" : "PASSWORD_KDF_OUTPUT_INVALID",
          });
        } catch (error) {
          results.push({ iterations, ok: false, stage: failureStage(error) });
        } finally {
          salt.fill(0);
        }
      }

      const pass = results.length === ITERATIONS.length &&
        results.every((result) => result.ok);

      return Response.json({
        ok: pass,
        stage: pass ? "PBKDF2_BACKEND_DIAGNOSTIC_PASS" : "PBKDF2_BACKEND_DIAGNOSTIC_FAIL",
        implementation: "derivePasswordVerifier",
        results,
        d1Configured: false,
        passwordOrSaltReturned: false,
        verifierReturned: false,
      }, { status: pass ? 200 : 500 });
    } finally {
      bytes.fill(0);
    }
  },
};
