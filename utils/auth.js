const crypto = require("crypto");

const failedLoginAttempts = new Map();
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60 * 1000;

function verifyPassword(password, stored) {
  if (typeof password !== "string" || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (
    parts.length !== 3
    || parts[0] !== "scrypt"
    || !/^[0-9a-f]{32}$/i.test(parts[1])
    || !/^[0-9a-f]{128}$/i.test(parts[2])
  ) {
    return false;
  }

  try {
    const salt = Buffer.from(parts[1], "hex");
    const expectedHash = Buffer.from(parts[2], "hex");
    const actualHash = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(actualHash, expectedHash);
  } catch {
    return false;
  }
}

function safeNext(value) {
  if (
    typeof value === "string"
    && value.startsWith("/")
    && !value.startsWith("//")
    && !value.includes("\\")
  ) {
    return value;
  }
  return "/";
}

function requireAuth(req, res, next) {
  if (req.session && req.session.user) {
    return next();
  }

  const acceptsJson = String(req.get("Accept") || "").includes("application/json");
  if (req.xhr || acceptsJson || req.method !== "GET") {
    return res.status(401).json({
      error: "Сесію завершено. Увійдіть знову.",
      login: "/login",
    });
  }

  const nextPath = encodeURIComponent(safeNext(req.originalUrl)).replace(/%2F/gi, "/");
  return res.redirect(`/login?next=${nextPath}`);
}

function getLoginBlockMinutes(ip) {
  const attempt = failedLoginAttempts.get(ip);
  if (!attempt || !attempt.blockedUntil) return 0;
  const remaining = attempt.blockedUntil - Date.now();
  if (remaining <= 0) {
    failedLoginAttempts.delete(ip);
    return 0;
  }
  return Math.ceil(remaining / 60000);
}

function recordFailedLogin(ip) {
  const current = failedLoginAttempts.get(ip);
  const failures = current && current.blockedUntil > Date.now()
    ? current.failures
    : current && !current.blockedUntil
      ? current.failures
      : 0;
  const nextFailures = failures + 1;
  const blockedUntil = nextFailures >= MAX_FAILED_ATTEMPTS
    ? Date.now() + LOCKOUT_MS
    : null;
  failedLoginAttempts.set(ip, { failures: nextFailures, blockedUntil });
  return blockedUntil ? Math.ceil(LOCKOUT_MS / 60000) : 0;
}

function resetFailedLogins(ip) {
  failedLoginAttempts.delete(ip);
}

function delayFailedLogin() {
  return new Promise((resolve) => setTimeout(resolve, 300));
}

module.exports = {
  delayFailedLogin,
  getLoginBlockMinutes,
  recordFailedLogin,
  requireAuth,
  resetFailedLogins,
  safeNext,
  verifyPassword,
};
