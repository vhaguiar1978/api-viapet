import express from "express";
import bcrypt from "bcryptjs";
import validator from "validator";
import jwt from "jsonwebtoken";
import net from "node:net";
import "dotenv/config";
import Users from "../../models/Users.js";
import Seller from "../../models/Seller.js";
import LoginHistory from "../../models/LoginHistory.js";
import { logActivity } from "../../service/activityLogger.js";
import {
  checkLoginRateLimit,
  clearAccountLoginFailures,
  recordFailedLogin,
} from "../../service/loginProtection.js";

const router = express.Router();

function getJwtSecret() {
  return (
    process.env.JWT_SECRET ||
    process.env.JWTSECRET ||
    process.env.JWT_SECRET_KEY ||
    "viapet_jwt_fallback_change_me"
  );
}

function buildAuthToken(user) {
  return jwt.sign(
    {
      id: user.id,
      role: user.role,
      establishment: user.establishment,
    },
    getJwtSecret(),
    { expiresIn: "7d" },
  );
}

function buildFirstAccessToken(user) {
  const token = jwt.sign(
    {
      id: user.id,
      role: user.role,
      establishment: user.establishment,
      firstaccess: true,
    },
    getJwtSecret(),
    { expiresIn: "7d" },
  );

  return {
    token,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  };
}

function readFirstAccessState(user) {
  if (!user?.recoveryPassToken || !user?.timeRecoveryPass) {
    return { active: false, reason: "missing" };
  }

  try {
    const decoded = jwt.verify(user.recoveryPassToken, getJwtSecret());
    const expiresAt = new Date(user.timeRecoveryPass);
    const active = decoded?.firstaccess === true && expiresAt >= new Date();
    return { active, decoded, expiresAt };
  } catch {
    return { active: false, reason: "invalid" };
  }
}

async function registerLoginHistory(userId, req, status = "success") {
  if (!userId) {
    return;
  }
  try {
    const clientIp = resolveClientIp(req) || "0.0.0.0";
    await LoginHistory.create({
      userId,
      ip: clientIp,
      userAgent: req.headers["user-agent"],
      status,
      device:
        req.headers["user-agent"]?.split("(")[1]?.split(")")[0] || "Unknown",
    });
  } catch (error) {
    console.warn("Falha ao gravar historico de login:", error.message);
  }
}

function normalizeIpCandidate(value) {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "undefined" || trimmed.toLowerCase() === "null") {
    return null;
  }
  const normalized = trimmed.startsWith("::ffff:") ? trimmed.replace("::ffff:", "") : trimmed;
  return net.isIP(normalized) ? normalized : null;
}

function resolveClientIp(req) {
  const xff = req?.headers?.["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    const first = xff.split(",")[0];
    const parsed = normalizeIpCandidate(first);
    if (parsed) return parsed;
  }

  const socketIp = normalizeIpCandidate(req?.socket?.remoteAddress);
  if (socketIp) return socketIp;

  const connectionIp = normalizeIpCandidate(req?.connection?.remoteAddress);
  if (connectionIp) return connectionIp;

  return null;
}

router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    const normalizedEmail = String(email || "").trim().toLowerCase();

    if (!normalizedEmail || !password) {
      return res.status(400).json({ message: "Preencha todos os campos" });
    }

    if (!validator.isEmail(normalizedEmail)) {
      return res.status(400).json({ message: "Email invalido" });
    }

    const loginContext = { ip: resolveClientIp(req), account: normalizedEmail };
    const rateLimit = checkLoginRateLimit(loginContext);
    if (!rateLimit.allowed) {
      res.set("Retry-After", String(rateLimit.retryAfterSeconds));
      logActivity({
        req,
        modulo: "security",
        acao: "login_rate_limited",
        descricao: "Tentativas de login temporariamente limitadas",
        metadata: { email: normalizedEmail, retryAfterSeconds: rateLimit.retryAfterSeconds },
      });
      return res.status(429).json({
        message: "Muitas tentativas de acesso. Aguarde alguns minutos e tente novamente.",
        retryAfter: rateLimit.retryAfterSeconds,
      });
    }

    const user = await Users.findOne({ where: { email: normalizedEmail } });

    if (!user) {
      const seller = await Seller.findOne({ where: { email: normalizedEmail, systemId: "VIAPET" } });
      if (seller) {
        const validSellerPassword = seller.passwordHash && await bcrypt.compare(password, seller.passwordHash);
        if (!validSellerPassword) {
          recordFailedLogin(loginContext);
          return res.status(401).json({ message: "Email ou senha invalidos" });
        }
        if (seller.status === "pending") return res.status(403).json({ message: "Seu cadastro foi recebido e aguarda liberação do administrador.", code: "SELLER_APPROVAL_PENDING" });
        if (seller.status !== "active") return res.status(403).json({ message: "Acesso comercial bloqueado. Fale com o administrador." });
        const token = jwt.sign({ id: seller.id, role: "seller", establishment: null, systemId: "VIAPET" }, getJwtSecret(), { expiresIn: "7d" });
        await seller.update({ lastAccessAt: new Date() }).catch(() => {});
        clearAccountLoginFailures(normalizedEmail);
        return res.status(200).json({
          message: `Login bem-sucedido! Bem-vindo novamente ${seller.name}`,
          token,
          role: "seller",
          user: { id: seller.id, name: seller.name, email: seller.email, role: "seller" },
        });
      }
      await registerLoginHistory(null, req, "failed");
      recordFailedLogin(loginContext);
      logActivity({
        req,
        modulo: "auth",
        acao: "login_failed",
        descricao: "Email não cadastrado",
        metadata: { email: normalizedEmail, reason: "user_not_found" },
      });
      return res.status(401).json({ message: "Email ou senha invalidos" });
    }

    if (!user.password || typeof user.password !== "string") {
      recordFailedLogin(loginContext);
      await registerLoginHistory(user.id, req, "failed");
      logActivity({
        req,
        userId: user.id,
        tenantId: user.establishment || user.id,
        nomeUsuario: user.name,
        modulo: "auth",
        acao: "login_failed",
        descricao: "Conta sem senha definida",
        metadata: { reason: "no_password" },
      });
      return res.status(401).json({ message: "Email ou senha invalidos" });
    }

    const validPassword = await bcrypt.compare(password, user.password);
    if (!validPassword) {
      const failedState = recordFailedLogin(loginContext);
      await registerLoginHistory(user.id, req, "failed");
      logActivity({
        req,
        userId: user.id,
        tenantId: user.establishment || user.id,
        nomeUsuario: user.name,
        modulo: "auth",
        acao: "login_failed",
        descricao: "Senha incorreta",
        metadata: { reason: "wrong_password" },
      });
      if (user.role === "admin") {
        logActivity({
          req,
          userId: user.id,
          tenantId: user.establishment || user.id,
          nomeUsuario: user.name,
          modulo: "security",
          acao: "admin_login_attack",
          descricao: "Tentativa com senha incorreta contra administrador",
          metadata: { email: normalizedEmail, rateLimited: failedState.blocked },
        });
      }
      return res.status(401).json({ message: "Email ou senha invalidos" });
    }

    if (user.registrationStatus && user.registrationStatus !== "cadastro_ativo") {
      await registerLoginHistory(user.id, req, "failed");
      return res.status(403).json({
        message: user.registrationStatus === "cadastro_bloqueado" ? "Cadastro bloqueado. Fale com o suporte." : "Confirme seu e-mail e telefone antes de entrar.",
        code: "REGISTRATION_NOT_ACTIVE",
        registrationId: user.id,
        registrationStatus: user.registrationStatus,
      });
    }

    if (!user.status) {
      logActivity({
        req,
        userId: user.id,
        tenantId: user.establishment || user.id,
        nomeUsuario: user.name,
        modulo: "auth",
        acao: "login_blocked",
        descricao: "Tentativa de login em conta inativa",
      });
      return res.status(403).json({
        message: "Usuario inativo. Entre em contato com o administrador.",
      });
    }

    const firstAccessState = readFirstAccessState(user);
    if (firstAccessState.active) {
      return res.status(200).json({
        requiresPasswordChange: true,
        firstAccessToken: user.recoveryPassToken,
        firstAccessExpiresAt: user.timeRecoveryPass,
        email: user.email,
        name: user.name,
        message: "Primeiro acesso identificado. Defina sua nova senha para entrar no sistema.",
      });
    }

    const token = buildAuthToken(user);

    clearAccountLoginFailures(normalizedEmail);

    await registerLoginHistory(user.id, req, "success");
    logActivity({
      req,
      userId: user.id,
      tenantId: user.establishment || user.id,
      nomeUsuario: user.name,
      modulo: "auth",
      acao: "login_success",
      descricao: `Login realizado por ${user.name}`,
      metadata: { role: user.role },
    });
    try {
      await user.update({ lastAccess: new Date() });
    } catch {
      // coluna pode nao existir em instancias antigas
    }

    return res.status(200).json({
      message: `Login bem-sucedido! Bem-vindo novamente ${user.name}`,
      token,
      role: user.role,
    });
  } catch (error) {
    console.error("Erro no login:", error);
    // Erros de conexão com BD: retornar 503 com mensagem clara
    const isDbError =
      error.code === "ERR_INVALID_IP_ADDRESS" ||
      error.name === "SequelizeConnectionError" ||
      error.name === "SequelizeConnectionRefusedError" ||
      error.name === "SequelizeHostNotFoundError" ||
      /ECONNREFUSED|ETIMEDOUT|ENETUNREACH|hostname/i.test(error.message || "");
    if (isDbError) {
      return res.status(503).json({
        message: "Serviço temporariamente indisponível. Banco de dados não alcançável.",
        code: "DB_UNAVAILABLE",
      });
    }
    return res.status(500).json({
      message: "Erro no servidor",
      error: error.message,
    });
  }
});

router.post("/login/complete-first-access", async (req, res) => {
  try {
    const { token, password } = req.body;

    if (!token || !password) {
      return res.status(400).json({
        message: "Informe a nova senha para concluir o primeiro acesso.",
      });
    }

    const decoded = jwt.verify(token, getJwtSecret());
    if (decoded?.firstaccess !== true) {
      return res.status(400).json({ message: "Token de primeiro acesso invalido." });
    }

    const user = await Users.findByPk(decoded.id);
    if (!user) {
      return res.status(404).json({ message: "Usuario nao encontrado." });
    }

    const firstAccessState = readFirstAccessState(user);
    if (!firstAccessState.active || user.recoveryPassToken !== token) {
      return res.status(401).json({
        message: "O primeiro acesso nao esta mais valido. Solicite uma nova senha provisoria.",
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    user.password = hashedPassword;
    user.recoveryPassToken = null;
    user.timeRecoveryPass = null;
    user.lastAccess = new Date();
    await user.save();

    const authToken = buildAuthToken(user);
    await registerLoginHistory(user.id, req, "success");

    return res.status(200).json({
      message: "Primeiro acesso concluido com sucesso.",
      token: authToken,
      role: user.role,
    });
  } catch (error) {
    console.error("Erro ao concluir primeiro acesso:", error);
    return res.status(401).json({
      message: "Nao foi possivel concluir o primeiro acesso.",
      error: error.message,
    });
  }
});

router.post("/login/reset-first-access", async (req, res) => {
  try {
    const { email } = req.body;
    const normalizedEmail = String(email || "").trim().toLowerCase();

    if (!normalizedEmail || !validator.isEmail(normalizedEmail)) {
      return res.status(400).json({ message: "Informe um email valido." });
    }

    const user = await Users.findOne({ where: { email: normalizedEmail } });
    if (!user) {
      return res.status(404).json({ message: "Usuario nao encontrado." });
    }

    const { token, expiresAt } = buildFirstAccessToken(user);
    user.recoveryPassToken = token;
    user.timeRecoveryPass = expiresAt;
    await user.save();

    return res.status(200).json({
      message: "Primeiro acesso resetado com sucesso.",
      firstAccessToken: token,
      firstAccessExpiresAt: expiresAt,
    });
  } catch (error) {
    return res.status(500).json({
      message: "Nao foi possivel resetar o primeiro acesso.",
      error: error.message,
    });
  }
});

export { buildFirstAccessToken, readFirstAccessState };
export default router;
