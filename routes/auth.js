const express = require("express");
const {
  delayFailedLogin,
  getLoginBlockMinutes,
  recordFailedLogin,
  resetFailedLogins,
  safeNext,
  verifyPassword,
} = require("../utils/auth");
const { serverError } = require("../utils/respond");

const router = express.Router();

function renderLogin(res, options = {}) {
  return res.status(options.status || 200).render("login", {
    title: "Вхід адміністратора",
    error: options.error || "",
    next: safeNext(options.next),
    hideNav: true,
  });
}

router.get("/login", (req, res) => {
  if (req.session && req.session.user) {
    return res.redirect("/");
  }
  return renderLogin(res, { next: req.query.next });
});

router.post("/login", async (req, res) => {
  const ip = req.ip;
  const blockedMinutes = getLoginBlockMinutes(ip);
  if (blockedMinutes > 0) {
    return renderLogin(res, {
      status: 429,
      error: `Забагато спроб. Спробуйте за ${blockedMinutes} хв.`,
      next: req.body.next,
    });
  }

  const login = typeof req.body.login === "string" ? req.body.login.trim() : "";
  const password = typeof req.body.password === "string" ? req.body.password : "";
  const configuredLogin = (process.env.ADMIN_LOGIN || "admin").trim();
  const loginMatches = login.toLowerCase() === configuredLogin.toLowerCase();
  const passwordMatches = verifyPassword(password, process.env.ADMIN_PASSWORD_HASH || "");

  if (!loginMatches || !passwordMatches) {
    await delayFailedLogin();
    const retryMinutes = recordFailedLogin(ip);
    if (retryMinutes > 0) {
      return renderLogin(res, {
        status: 429,
        error: `Забагато спроб. Спробуйте за ${retryMinutes} хв.`,
        next: req.body.next,
      });
    }
    return renderLogin(res, {
      status: 401,
      error: "Невірний логін або пароль",
      next: req.body.next,
    });
  }

  resetFailedLogins(ip);
  try {
    await new Promise((resolve, reject) => {
      req.session.regenerate((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    req.session.user = { login: configuredLogin };
    return res.redirect(safeNext(req.body.next));
  } catch (err) {
    serverError(res, err, "Вхід адміністратора", false);
  }
});

router.post("/logout", (req, res) => {
  if (!req.session) {
    res.clearCookie("connect.sid");
    return res.redirect("/login");
  }
  req.session.destroy((err) => {
    if (err) {
      return serverError(res, err, "Завершення сесії", false);
    }
    res.clearCookie("connect.sid", {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
    });
    return res.redirect("/login");
  });
});

module.exports = router;
