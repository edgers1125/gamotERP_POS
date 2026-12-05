// P-A1 — the POS API client (src/contracts.ts `PosApi`), implementing backend/src/pos-api/contract.ts exactly.
//   * Enrollment calls carry no auth (gated by the one-time code).
//   * POST /pos/device/token carries only a DPoP proof; the device token it returns is cached in memory and re-fetched
//     shortly before it expires, or once after a 401.
//   * Device calls: `Authorization: DPoP <device token>` + `DPoP: <proof with ath>`.
//   * Cashier calls: additionally `X-Cashier-Token` from cashierSession.tokenForApi() (P-A4; imported lazily — that
//     module imports this one).
// Every failure is an ApiError: status 0 = network/timeout (offline), code DEVICE_REVOKED / APP_UPDATE_REQUIRED from
// the server, fieldErrors from a Zod 400 (message = the first field error, as the web app shows).
// Every response (any status) also feeds the server-clock offset (src/device/serverClock.ts: body `server_time`, else
// the `Date` header) that DPoP proofs take their `iat` from; a 401 that moved the offset (the server refused the
// proof's iat — a tablet with a wrong clock) is retried once with a fresh proof.
// License lease (contract "License lease", src/license/): every check-in response (device token, heartbeat, bootstrap)
// is handed to src/license/licenseEvents.ts — `license` absent included (= the server issues no leases); a 403
// SUBSCRIPTION_LOCKED signals the lock, and a success of a call a locked company is refused signals "not locked".
import * as Crypto from 'expo-crypto';

import type {
  CashierSessionRequest,
  CashierSessionResponse,
  DeviceTokenResponse,
  EnrollChallengeRequest,
  EnrollChallengeResponse,
  EnrollRequest,
  EnrollResponse,
  HeartbeatRequest,
  HeartbeatResponse,
  PosApprovalKind,
  PosApprover,
  PosBootstrap,
  PosCatalog,
  PosClient,
  PosClientCompany,
  PosFillPrescriptionDoctorResponse,
  PosOpenPrescription,
  PosPrescriptionCheckRequest,
  PosPrescriptionCheckResponse,
  PosPrescriptionDoctor,
  PosDisplayConfig,
  PosDisplayImage,
  PosBrand,
  PosLicense,
  PosLicensePublicKey,
  PosRefundResponse,
  PosSaleRow,
  PosStockRow,
  PosAttendanceEmployees,
  PosAttendanceKiosk,
  PosAttendancePunchResult,
  PosAttendanceTicket,
  SyncOp,
  SyncRequest,
  SyncResponse,
} from '@pos-api/contract';
import type { PosReadingOp, PosReadingsRequest, PosReadingsResponse } from '../bir/readingContract';
import { appVersionName } from '../config/runtime';
import { serverConfig } from '../config/serverConfig';
import { ApiError } from '../contracts';
import type { AttendanceApi, PosApi } from '../contracts';
import { base64ToBase64Url } from '../device/base64url';
import { deviceKey } from '../device/deviceKey';
import { jose } from '../device/jose';
import { serverClock } from '../device/serverClock';
import { emitLicenseSignal } from '../license/licenseEvents';
import type { PosSlipBirInvoiceResponse } from '../sale/orderSlip';

const DEFAULT_TIMEOUT_MS = 20_000;
const LONG_TIMEOUT_MS = 60_000; // catalog download, sync batches, enrollment (key generation + Play Integrity)
const TOKEN_REFRESH_MARGIN_MS = 60_000;

/** 426 from the server: this app build is older than the terminal's min_app_version. */
export class AppUpdateRequiredError extends ApiError {
  constructor(
    status: number,
    message: string,
    public minAppVersion: string | null,
  ) {
    super(status, message, 'APP_UPDATE_REQUIRED', null);
  }
}

/** The app's version as sent to the server (app.json `version` of the installed build). */
export function appVersion(): string {
  return appVersionName();
}

type AuthKind = 'none' | 'proof' | 'device' | 'cashier';

// Check-ins: they carry `license` and keep working while the subscription is locked (contract ERRORS).
const CHECK_IN_SOURCES: Record<string, 'token' | 'heartbeat' | 'bootstrap'> = {
  '/pos/device/token': 'token',
  '/pos/heartbeat': 'heartbeat',
  '/pos/bootstrap': 'bootstrap',
};
// Also answered while locked, so their success says nothing about the lock.
const ALLOWED_WHILE_LOCKED = new Set(['/pos/sync', '/pos/receipt/logo', '/pos/attendance/punches']);

function emitLicenseFromResponse(spec: RequestSpec, body: unknown): void {
  const source = CHECK_IN_SOURCES[spec.path];
  if (source) {
    const b = isRecord(body) ? body : {};
    const license = isRecord(b.license) ? (b.license as unknown as PosLicense) : undefined;
    const publicKeys = Array.isArray(b.license_public_keys) ? (b.license_public_keys as PosLicensePublicKey[]) : undefined;
    emitLicenseSignal({ kind: 'check-in', source, license, publicKeys });
  } else if ((spec.auth === 'device' || spec.auth === 'cashier') && !ALLOWED_WHILE_LOCKED.has(spec.path)) {
    emitLicenseSignal({ kind: 'not-locked' });
  }
}

interface RequestSpec {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT';
  path: string; // e.g. "/pos/bootstrap"
  query?: Record<string, string | undefined>;
  body?: unknown;
  /** multipart/form-data instead of a JSON body — a factory, so a retry (401) sends a fresh FormData. */
  form?: () => FormData;
  /** Non-2xx statuses whose JSON body is the answer (returned, not thrown) — e.g. 422 REJECTED of a punch upload. */
  acceptStatuses?: number[];
  auth: AuthKind;
  timeoutMs?: number;
}

// ---- device access token (memory only) ----
let deviceToken: { token: string; expiresAt: number } | null = null;
let tokenInFlight: Promise<string> | null = null;

/** Forget the cached device token (e.g. after re-enrollment or revocation). */
export function resetDeviceToken() {
  deviceToken = null;
  tokenInFlight = null;
}

async function getDeviceToken(): Promise<string> {
  if (deviceToken && deviceToken.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) return deviceToken.token;
  if (!tokenInFlight) {
    tokenInFlight = (async () => {
      const res = await send<DeviceTokenResponse>({ method: 'POST', path: '/pos/device/token', auth: 'proof' });
      if (!res || typeof res.access_token !== 'string' || !res.access_token) {
        throw new ApiError(502, 'The server returned no device token');
      }
      const ttlMs = (Number(res.expires_in) > 0 ? Number(res.expires_in) : 60) * 1000;
      deviceToken = { token: res.access_token, expiresAt: Date.now() + ttlMs };
      return res.access_token;
    })().finally(() => {
      tokenInFlight = null;
    });
  }
  return tokenInFlight;
}

/** Device-auth headers for a request made outside `send` (the real-time WebSocket handshake, src/sync/realtime.ts):
 * `Authorization: DPoP <device token>` + a DPoP proof (with `ath`) for `method` and `httpUrl` — the HTTP(S) form of
 * the URL, which is what the server checks `htu` against. Same token cache and proof as every REST device call. */
export async function deviceAuthHeaders(method: 'GET' | 'POST', httpUrl: string): Promise<Record<string, string>> {
  const token = await getDeviceToken();
  return { Authorization: `DPoP ${token}`, DPoP: await jose.dpopProof(method, httpUrl, token) };
}

async function cashierToken(): Promise<string | null> {
  const { cashierSession } = await import('../auth/cashierSession');
  return cashierSession.tokenForApi();
}

// ---- transport ----

async function baseUrl(): Promise<string> {
  const base = await serverConfig.getBaseUrl();
  if (!base) throw new ApiError(0, 'No server is set up on this device — enroll it first', 'NOT_CONFIGURED');
  return base;
}

function buildUrl(base: string, path: string, query?: Record<string, string | undefined>): string {
  const qs = Object.entries(query ?? {})
    .filter((e): e is [string, string] => e[1] !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `${base}${path}${qs ? `?${qs}` : ''}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function defaultMessage(status: number): string {
  if (status === 401) return 'This device is not authorized — try again, or re-enroll it';
  if (status === 403) return 'You are not allowed to do this';
  if (status === 404) return 'Not found on the server';
  if (status === 413) return 'Too much data for the server in one request';
  if (status === 426) return 'This app is too old for the terminal — install the update';
  if (status === 429) return 'Too many attempts — wait a few minutes and try again';
  if (status >= 500) return 'The server had a problem — try again';
  return `Request failed (HTTP ${status})`;
}

function toApiError(status: number, body: unknown): ApiError {
  const b = isRecord(body) ? body : {};
  const details = isRecord(b.details) ? b.details : null;

  let fieldErrors: Record<string, string[]> | null = null;
  if (details && isRecord(details.fieldErrors)) {
    fieldErrors = {};
    for (const [field, msgs] of Object.entries(details.fieldErrors)) {
      if (Array.isArray(msgs)) {
        const list = msgs.filter((m): m is string => typeof m === 'string' && m.length > 0);
        if (list.length) fieldErrors[field] = list;
      }
    }
    if (Object.keys(fieldErrors).length === 0) fieldErrors = null;
  }
  const firstFieldError = fieldErrors ? Object.values(fieldErrors)[0]?.[0] : undefined;
  const formErrors = details && Array.isArray(details.formErrors) ? details.formErrors : [];
  const firstFormError = formErrors.find((m): m is string => typeof m === 'string' && m.length > 0);
  const serverMessage = typeof b.error === 'string' && b.error ? b.error : undefined;
  const message = firstFieldError ?? firstFormError ?? serverMessage ?? defaultMessage(status);

  const code = typeof b.code === 'string' && b.code ? b.code : status === 426 ? 'APP_UPDATE_REQUIRED' : null;
  if (code === 'APP_UPDATE_REQUIRED') {
    return new AppUpdateRequiredError(status, message, typeof b.min_app_version === 'string' ? b.min_app_version : null);
  }
  return new ApiError(status, message, code, fieldErrors, details);
}

async function send<T>(spec: RequestSpec, retried = false): Promise<T> {
  const url = buildUrl(await baseUrl(), spec.path, spec.query);
  const headers: Record<string, string> = { Accept: 'application/json' };
  // A FormData body sets its own multipart Content-Type (with the boundary).
  if (spec.body !== undefined && !spec.form) headers['Content-Type'] = 'application/json';

  if (spec.auth === 'proof') {
    headers.DPoP = await jose.dpopProof(spec.method, url);
  } else if (spec.auth === 'device' || spec.auth === 'cashier') {
    let cashier: string | null = null;
    if (spec.auth === 'cashier') {
      cashier = await cashierToken();
      if (!cashier) {
        throw new ApiError(401, 'A cashier must sign in online to do this', 'CASHIER_SIGN_IN_REQUIRED');
      }
    }
    const token = await getDeviceToken();
    headers.Authorization = `DPoP ${token}`;
    headers.DPoP = await jose.dpopProof(spec.method, url, token);
    if (cashier) headers['X-Cashier-Token'] = cashier;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, spec.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  let status: number;
  let text: string;
  let dateHeader: string | null = null;
  let headersAt = 0;
  try {
    const res = await fetch(url, {
      method: spec.method,
      headers,
      body: spec.form ? spec.form() : spec.body !== undefined ? JSON.stringify(spec.body) : undefined,
      signal: controller.signal,
    });
    headersAt = Date.now();
    status = res.status;
    dateHeader = res.headers.get('date');
    text = await res.text();
  } catch {
    throw new ApiError(
      0,
      timedOut ? 'The server did not answer in time — check the connection' : 'Cannot reach the server — check the connection',
      timedOut ? 'TIMEOUT' : 'NETWORK',
    );
  } finally {
    clearTimeout(timer);
  }

  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }

  // Server clock (DPoP iat): body `server_time` when present (success bodies; a 401 for a bad/stale proof), else `Date`.
  const clockMoved = await serverClock
    .observe(isRecord(body) ? body.server_time : undefined, dateHeader, headersAt)
    .catch(() => false);

  if (status >= 200 && status < 300) {
    if (body === null && text) throw new ApiError(502, 'The server sent an unreadable response');
    emitLicenseFromResponse(spec, body);
    return body as T;
  }

  if (spec.acceptStatuses?.includes(status) && isRecord(body)) return body as T;

  const error = toApiError(status, body);
  if (status === 403 && error.code === 'SUBSCRIPTION_LOCKED') emitLicenseSignal({ kind: 'locked', source: 'rest' });
  if (status === 401 && (spec.auth === 'device' || spec.auth === 'cashier') && error.code !== 'DEVICE_REVOKED') {
    // Token expired/rejected (server restart, clock skew…): get a fresh device token and try once more (its proof and
    // the retry's proof use the just-corrected server clock when this 401 was the proof's iat).
    resetDeviceToken();
    if (!retried) return send<T>(spec, true);
  }
  if (status === 401 && spec.auth === 'proof' && clockMoved && !retried) {
    // POST /pos/device/token or enroll refused the proof and the response showed our clock estimate was off: the
    // offset is corrected now — one more try with a fresh proof (same body; nothing was consumed by a refused proof).
    return send<T>(spec, true);
  }
  throw error;
}

function asArray<T>(value: unknown, what: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (isRecord(value) && Array.isArray(value.items)) return value.items as T[];
  throw new ApiError(502, `The server sent an unexpected ${what} list`);
}

// ---- the API ----

export const api: PosApi = {
  async enrollChallenge(code) {
    const body: EnrollChallengeRequest = { code: code.trim().toUpperCase() };
    return send<EnrollChallengeResponse>({ method: 'POST', path: '/pos/device/enroll/challenge', body, auth: 'none' });
  },

  async enroll({ code, challenge }) {
    resetDeviceToken();
    const { publicJwk, attestationChain } = await deviceKey.createKey(challenge.challenge);

    let integrityToken: string | null = null;
    if (challenge.play_integrity_cloud_project_number) {
      // requestHash = base64url(SHA-256(challenge)) — the challenge string as received (contract EnrollRequest).
      const hash = base64ToBase64Url(
        await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, challenge.challenge, {
          encoding: Crypto.CryptoEncoding.BASE64,
        }),
      );
      integrityToken = await deviceKey.integrityToken(hash, challenge.play_integrity_cloud_project_number);
    }

    const info = await deviceKey.deviceInfo();
    const body: EnrollRequest = {
      code: code.trim().toUpperCase(),
      public_key_jwk: publicJwk,
      attestation_chain: attestationChain,
      integrity_token: integrityToken,
      device: { model: info.model, serial: info.serial, app_version: appVersion(), android_sdk: info.androidSdk },
    };
    return send<EnrollResponse>({
      method: 'POST',
      path: '/pos/device/enroll',
      body,
      // The server requires a DPoP proof signed by the key being enrolled (proof of possession; the key now exists).
      auth: 'proof',
      timeoutMs: LONG_TIMEOUT_MS,
    });
  },

  async cashierSession(email, password, mfaCode) {
    const body: CashierSessionRequest = { email: email.trim(), password };
    if (mfaCode) body.mfa_code = mfaCode.trim();
    return send<CashierSessionResponse>({ method: 'POST', path: '/pos/session', body, auth: 'device' });
  },

  async bootstrap() {
    return send<PosBootstrap>({ method: 'GET', path: '/pos/bootstrap', auth: 'device' });
  },

  async catalog() {
    return send<PosCatalog>({ method: 'GET', path: '/pos/catalog', auth: 'device', timeoutMs: LONG_TIMEOUT_MS });
  },

  async clients(search) {
    const res = await send<unknown>({ method: 'GET', path: '/pos/clients', query: { search: search.trim() }, auth: 'cashier' });
    return asArray<PosClient>(res, 'client');
  },

  async clientCompanies(search) {
    const res = await send<unknown>({ method: 'GET', path: '/pos/client-companies', query: { search: search.trim() }, auth: 'cashier' });
    return asArray<PosClientCompany>(res, 'client company');
  },

  async clientCompany(id) {
    return send<PosClientCompany>({ method: 'GET', path: `/pos/client-companies/${id}`, auth: 'cashier' });
  },

  async approvers(kind: PosApprovalKind) {
    const res = await send<unknown>({ method: 'GET', path: '/pos/approvers', query: { kind }, auth: 'cashier' });
    return asArray<PosApprover>(res, 'approver');
  },

  async prescriptionDoctors() {
    const res = await send<unknown>({ method: 'GET', path: '/pos/prescription-doctors', auth: 'cashier', timeoutMs: LONG_TIMEOUT_MS });
    if (!isRecord(res) || typeof res.version !== 'string' || !Array.isArray(res.items)) {
      throw new ApiError(502, 'The server sent an unexpected doctors list');
    }
    return { version: res.version, truncated: res.truncated === true, items: res.items as PosPrescriptionDoctor[] };
  },

  async createPrescriptionDoctor(body) {
    return send<PosPrescriptionDoctor>({ method: 'POST', path: '/pos/prescription-doctors', body, auth: 'cashier' });
  },

  async fillPrescriptionDoctor(id, body) {
    return send<PosFillPrescriptionDoctorResponse>({ method: 'PATCH', path: `/pos/prescription-doctors/${id}/fill-missing`, body, auth: 'cashier' });
  },

  async openPrescriptions(clientId) {
    const res = await send<unknown>({ method: 'GET', path: `/pos/clients/${clientId}/open-prescriptions`, auth: 'cashier' });
    return asArray<PosOpenPrescription>(res, 'open prescription');
  },

  async checkPrescription(body: PosPrescriptionCheckRequest) {
    return send<PosPrescriptionCheckResponse>({ method: 'POST', path: '/pos/prescriptions/check', body, auth: 'cashier' });
  },

  async stock(skuIds) {
    if (skuIds.length === 0) return [];
    const res = await send<unknown>({ method: 'GET', path: '/pos/stock', query: { sku_ids: skuIds.join(',') }, auth: 'cashier' });
    return asArray<PosStockRow>(res, 'stock');
  },

  async sales(date) {
    const res = await send<unknown>({ method: 'GET', path: '/pos/sales', query: { date }, auth: 'cashier' });
    return asArray<PosSaleRow>(res, 'sales');
  },

  async sync(ops: SyncOp[]) {
    const body: SyncRequest = { ops };
    return send<SyncResponse>({ method: 'POST', path: '/pos/sync', body, auth: 'device', timeoutMs: LONG_TIMEOUT_MS });
  },

  async readings(ops: PosReadingOp[]) {
    const body: PosReadingsRequest = { ops };
    return send<PosReadingsResponse>({ method: 'POST', path: '/pos/readings', body, auth: 'device', timeoutMs: LONG_TIMEOUT_MS });
  },

  async refund(input) {
    return send<PosRefundResponse>({ method: 'POST', path: '/pos/refunds', body: input, auth: 'cashier', timeoutMs: LONG_TIMEOUT_MS });
  },

  async setSlipBirInvoiceNumber(batchId, birInvoiceNumber) {
    return send<PosSlipBirInvoiceResponse>({
      method: 'PUT',
      path: `/pos/sales/${encodeURIComponent(String(batchId))}/bir-invoice-number`,
      body: { bir_invoice_number: birInvoiceNumber },
      auth: 'cashier',
    });
  },

  async heartbeat(input: HeartbeatRequest) {
    return send<HeartbeatResponse>({ method: 'POST', path: '/pos/heartbeat', body: input, auth: 'device' });
  },

  async display() {
    return send<PosDisplayConfig>({ method: 'GET', path: '/pos/display', auth: 'device' });
  },

  async displayLogo() {
    return send<PosDisplayImage>({ method: 'GET', path: '/pos/display/logo', auth: 'device', timeoutMs: LONG_TIMEOUT_MS });
  },

  async displayAd(id: number) {
    return send<PosDisplayImage>({ method: 'GET', path: `/pos/display/ads/${encodeURIComponent(String(id))}`, auth: 'device', timeoutMs: LONG_TIMEOUT_MS });
  },

  async cashierBrand() {
    return send<PosBrand>({ method: 'GET', path: '/pos/cashier/brand', auth: 'cashier' });
  },

  async cashierBrandLogo() {
    return send<PosDisplayImage>({ method: 'GET', path: '/pos/cashier/brand/logo', auth: 'cashier', timeoutMs: LONG_TIMEOUT_MS });
  },

  async receiptLogo() {
    return send<PosDisplayImage>({ method: 'GET', path: '/pos/receipt/logo', auth: 'device', timeoutMs: LONG_TIMEOUT_MS });
  },
};

// ---- attendance kiosk mode (contract "Attendance kiosk mode"; device auth only, no cashier) ----

export const attendanceApi: AttendanceApi = {
  async kiosk() {
    return send<PosAttendanceKiosk>({ method: 'GET', path: '/pos/attendance/kiosk', auth: 'device' });
  },

  async employees() {
    return send<PosAttendanceEmployees>({ method: 'GET', path: '/pos/attendance/employees', auth: 'device' });
  },

  async pin(input) {
    return send<PosAttendanceTicket>({ method: 'POST', path: '/pos/attendance/pin', body: input, auth: 'device' });
  },

  async punch({ punchText, signature, files }) {
    const form = () => {
      const fd = new FormData();
      fd.append('punch', punchText);
      fd.append('signature', signature);
      // React Native's FormData reads a { uri, name, type } part from the file — the exact bytes whose sha256 was signed.
      for (const f of files) fd.append(f.name, { uri: f.uri, name: f.filename, type: 'image/jpeg' } as unknown as Blob);
      return fd;
    };
    return send<PosAttendancePunchResult>({
      method: 'POST',
      path: '/pos/attendance/punches',
      form,
      acceptStatuses: [422],
      auth: 'device',
      timeoutMs: LONG_TIMEOUT_MS,
    });
  },
};
