import express from "express";
import Custumers from "../models/Custumers.js";
import auth from "../middlewares/auth.js";
import { Op } from "sequelize";
import Pets from "../models/Pets.js";
import Sequelize from "sequelize";
import Belongings from "../models/Belongings.js";
import Appointment from "../models/Appointment.js";
import Services from "../models/Services.js";
import Sales from "../models/Sales.js";
import SaleItem from "../models/SaleItem.js";
import Product from "../models/Products.js";
import AppointmentItem from "../models/AppointmentItem.js";
import AppointmentPayment from "../models/AppointmentPayment.js";
import AppointmentStatusHistory from "../models/AppointmentStatusHistory.js";
import Finance from "../models/Finance.js";
import ReconciliationMatch from "../models/ReconciliationMatch.js";
import sequelize from "../database/config.js";
import { logActivity } from "../service/activityLogger.js";
import { calculateAppointmentOutstandingSummary, syncAppointmentFinance } from "../service/appointmentFinance.js";
const router = express.Router();

function getAppointmentFinanceIds(appointments = [], payments = []) {
  return [...new Set([
    ...appointments.map((appointment) => appointment.financeId),
    ...payments.map((payment) => payment.financeId),
  ].filter(Boolean).map(Number))];
}

function isAppointmentFinanceReference(reference) {
  const normalizedReference = String(reference || "").trim().toLowerCase();
  return (
    normalizedReference === "appointment" ||
    normalizedReference.startsWith("appointment_payment:") ||
    normalizedReference.startsWith("appointment_balance:") ||
    normalizedReference.startsWith("appointment_free:")
  );
}

function isAgendaFinanceRow(finance = {}) {
  const reference = String(finance.reference || "").trim().toLowerCase();
  const description = String(finance.description || "").trim().toLowerCase();
  const category = String(finance.category || "").trim().toLowerCase();
  const subCategory = String(finance.subCategory || "").trim().toLowerCase();

  return (
    reference === "appointment" ||
    reference.startsWith("appointment_payment:") ||
    reference.startsWith("appointment_balance:") ||
    reference.startsWith("appointment_free:") ||
    description.startsWith("agendamento") ||
    description.startsWith("saldo agendamento") ||
    category.includes("agendamento") ||
    subCategory.includes("agenda")
  );
}

function getAgendaFinanceReferenceKind(reference) {
  const normalizedReference = String(reference || "").trim().toLowerCase();

  if (normalizedReference.startsWith("appointment_balance:")) return "balance";
  if (normalizedReference.startsWith("appointment_free:")) return "free";
  if (normalizedReference.startsWith("appointment_payment:")) return "payment";
  if (normalizedReference === "appointment") return "legacy";
  return "other";
}

function parseAppointmentIdFromFinanceReference(reference) {
  const normalizedReference = String(reference || "").trim();
  const [prefix, appointmentId] = normalizedReference.split(":");
  if ((prefix === "appointment_balance" || prefix === "appointment_free") && appointmentId) {
    return appointmentId;
  }
  return null;
}

function toComparableTimestamp(value) {
  if (!value) return 0;
  const normalizedValue =
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? `${value}T12:00:00`
      : value;
  const parsedTimestamp = new Date(normalizedValue).getTime();
  return Number.isFinite(parsedTimestamp) ? parsedTimestamp : 0;
}

function normalizeAgendaPetName(value) {
  return String(value || "").trim().toLowerCase();
}

function getFinanceDateKey(finance = {}) {
  const sourceValue = finance.dueDate || finance.date;
  if (!sourceValue) return "";
  if (typeof sourceValue === "string" && /^\d{4}-\d{2}-\d{2}/.test(sourceValue)) {
    return sourceValue.slice(0, 10);
  }
  const parsedDate = new Date(sourceValue);
  if (Number.isNaN(parsedDate.getTime())) return "";
  return parsedDate.toISOString().slice(0, 10);
}

function getSaoPauloTodayString() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Sao_Paulo",
  }).format(new Date());
}

function extractDateOnly(value) {
  if (!value) return "";
  const raw = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toISOString().slice(0, 10);
}

function isDueTodayOrPast(value, fallbackValue = null) {
  const dueDate = extractDateOnly(value || fallbackValue);
  if (!dueDate) return true;
  return dueDate <= getSaoPauloTodayString();
}

function parseAppointmentPaymentIdFromFinanceReference(reference) {
  const normalizedReference = String(reference || "").trim();
  const [prefix, paymentId] = normalizedReference.split(":");
  return prefix === "appointment_payment" && paymentId ? paymentId : null;
}

function isAppointmentPaymentSettled(payment) {
  if (!payment) return false;
  const status = String(payment.status || "").trim().toLowerCase();
  return status === "pago" || Boolean(payment.paidAt);
}

function extractLegacyFinancePetName(description) {
  const parts = String(description || "")
    .split(" - ")
    .map((part) => String(part || "").trim())
    .filter(Boolean);
  if (parts.length < 3) return "";
  return normalizeAgendaPetName(parts[parts.length - 1]);
}

function getAgendaAppointmentDisplayKey(appointment) {
  if (!appointment) return null;

  const packageGroupId = String(appointment.packageGroupId || "").trim();
  if (packageGroupId) {
    return `package|${packageGroupId.toLowerCase()}`;
  }

  const customerId = String(appointment.customerId || "").trim();
  const petId = String(appointment.petId || "").trim();
  const date = String(appointment.date || "").trim();
  const time = String(appointment.time || "").trim();

  if (!customerId && !petId) {
    return String(appointment.id || "").trim() || null;
  }

  return [customerId || "sem-cliente", petId || "sem-pet", date, time]
    .map((part) => String(part || "").trim().toLowerCase())
    .join("|");
}

function getAgendaFinancePriority({ finance, appointment, payment, referenceKind }) {
  const priorityByType = {
    balance: 500,
    free: 450,
    payment: 400,
    legacy: 100,
    other: 50,
  };

  let score = priorityByType[referenceKind] || 0;
  if (appointment && Number(appointment.financeId) === Number(finance.id)) {
    if (referenceKind === "balance" || referenceKind === "free") score += 250;
    else if (referenceKind === "legacy") score += 80;
  }
  if (String(finance.status || "").trim().toLowerCase() === "pago") score += 25;
  if (String(payment?.status || "").trim().toLowerCase() === "pago") score += 15;
  return score;
}

async function keepOnlyCurrentAgendaFinanceRows(finances = [], usersId) {
  const rows = Array.isArray(finances) ? finances : [];
  const agendaRows = rows.filter((item) => isAgendaFinanceRow(item));
  if (!agendaRows.length) return rows;

  const financeIds = agendaRows.map((item) => item?.id).filter(Boolean);
  if (!financeIds.length) return rows;

  const appointmentIdsFromReferences = [
    ...new Set(
      agendaRows
        .map((item) => parseAppointmentIdFromFinanceReference(item.reference))
        .filter(Boolean),
    ),
  ];
  const legacyDates = [
    ...new Set(
      agendaRows
        .filter((item) => getAgendaFinanceReferenceKind(item.reference) === "legacy")
        .map((item) => getFinanceDateKey(item))
        .filter(Boolean),
    ),
  ];

  const appointmentPayments = await AppointmentPayment.findAll({
    attributes: ["id", "appointmentId", "financeId", "dueDate", "paidAt", "status", "createdAt", "updatedAt"],
    where: {
      usersId,
      financeId: {
        [Op.in]: financeIds,
      },
    },
  });

  const appointmentIdsFromPayments = [
    ...new Set(appointmentPayments.map((item) => item?.appointmentId).filter(Boolean)),
  ];

  const appointmentFilters = [
    {
      financeId: {
        [Op.in]: financeIds,
      },
    },
  ];
  const mappedAppointmentIds = [
    ...new Set([...appointmentIdsFromReferences, ...appointmentIdsFromPayments]),
  ];
  if (mappedAppointmentIds.length > 0) {
    appointmentFilters.push({
      id: {
        [Op.in]: mappedAppointmentIds,
      },
    });
  }

  const directAppointments = await Appointment.findAll({
    attributes: ["id", "financeId", "customerId", "petId", "package", "packageGroupId", "packageNumber", "packageMax", "date", "time", "createdAt", "updatedAt"],
    where: {
      usersId,
      [Op.or]: appointmentFilters,
    },
  });
  const legacyDateAppointments = legacyDates.length > 0
    ? await Appointment.findAll({
        attributes: ["id", "financeId", "customerId", "petId", "package", "packageGroupId", "packageNumber", "packageMax", "date", "time", "createdAt", "updatedAt"],
        where: {
          usersId,
          date: {
            [Op.in]: legacyDates,
          },
        },
      })
    : [];
  const appointments = [
    ...new Map(
      [...directAppointments, ...legacyDateAppointments].map((item) => [String(item.id), item]),
    ).values(),
  ];
  const petIds = [...new Set(appointments.map((item) => item?.petId).filter(Boolean))];
  const pets = petIds.length > 0
    ? await Pets.findAll({
        attributes: ["id", "name"],
        where: {
          id: {
            [Op.in]: petIds,
          },
        },
      })
    : [];

  const appointmentById = new Map(appointments.map((item) => [String(item.id), item]));
  const appointmentByLegacyFinanceId = new Map(
    appointments
      .filter((item) => item?.financeId)
      .map((item) => [Number(item.financeId), item]),
  );
  const paymentByFinanceId = new Map(
    appointmentPayments
      .filter((item) => item?.financeId)
      .map((item) => [Number(item.financeId), item]),
  );
  const petById = new Map(pets.map((item) => [String(item.id), item]));
  const appointmentsByPetDate = new Map();

  for (const appointment of appointments) {
    const petName = normalizeAgendaPetName(petById.get(String(appointment.petId))?.name);
    const dateKey = String(appointment.date || "").slice(0, 10);
    if (!petName || !dateKey) continue;

    const petDateKey = `${petName}|${dateKey}`;
    const currentAppointment = appointmentsByPetDate.get(petDateKey);
    const currentTimestamp = Math.max(
      toComparableTimestamp(currentAppointment?.updatedAt),
      toComparableTimestamp(currentAppointment?.createdAt),
    );
    const nextTimestamp = Math.max(
      toComparableTimestamp(appointment.updatedAt),
      toComparableTimestamp(appointment.createdAt),
    );
    if (!currentAppointment || nextTimestamp >= currentTimestamp) {
      appointmentsByPetDate.set(petDateKey, appointment);
    }
  }

  const selectedAgendaFinanceIds = new Set();
  const selectedRowsByAppointment = new Map();

  for (const finance of agendaRows) {
    const financeId = Number(finance.id);
    const referenceKind = getAgendaFinanceReferenceKind(finance.reference);
    const payment = paymentByFinanceId.get(financeId) || null;
    const appointmentId =
      payment?.appointmentId ||
      parseAppointmentIdFromFinanceReference(finance.reference) ||
      appointmentByLegacyFinanceId.get(financeId)?.id ||
      `finance:${financeId}`;
    let appointment = appointmentById.get(String(appointmentId)) || null;
    if (!appointment && referenceKind === "legacy") {
      const petName = extractLegacyFinancePetName(finance.description);
      const dateKey = getFinanceDateKey(finance);
      appointment = appointmentsByPetDate.get(`${petName}|${dateKey}`) || null;
    }
    const displayGroupKey = getAgendaAppointmentDisplayKey(appointment) || String(appointmentId);
    const priority = getAgendaFinancePriority({
      finance,
      appointment,
      payment,
      referenceKind,
    });
    const timestamp = Math.max(
      toComparableTimestamp(finance.updatedAt),
      toComparableTimestamp(finance.createdAt),
      toComparableTimestamp(finance.dueDate),
      toComparableTimestamp(finance.date),
      toComparableTimestamp(payment?.updatedAt),
      toComparableTimestamp(payment?.createdAt),
      toComparableTimestamp(payment?.paidAt),
      toComparableTimestamp(payment?.dueDate),
      toComparableTimestamp(appointment?.updatedAt),
      toComparableTimestamp(appointment?.createdAt),
      toComparableTimestamp(appointment?.date),
    );
    const currentSelection = selectedRowsByAppointment.get(displayGroupKey);

    if (!currentSelection || priority > currentSelection.priority || (priority === currentSelection.priority && timestamp >= currentSelection.timestamp)) {
      selectedRowsByAppointment.set(displayGroupKey, {
        financeId,
        priority,
        timestamp,
      });
    }
  }

  for (const selection of selectedRowsByAppointment.values()) {
    selectedAgendaFinanceIds.add(selection.financeId);
  }

  return rows.filter((finance) => {
    if (!isAgendaFinanceRow(finance)) return true;
    return selectedAgendaFinanceIds.has(Number(finance.id));
  });
}

router.get("/customers/search", auth, async (req, res) => {
  try {
    const { term } = req.query;
    const { establishment } = req.user;

    if (!term) {
      return res.status(400).json({
        message: "Termo de busca é obrigatório",
      });
    }

    const customers = await Custumers.findAll({
      where: {
        usersId: establishment,
        [Op.or]: [
          { name: { [Op.like]: `${term}%` } }, // Nome começa com o termo
          { email: { [Op.like]: `${term}%` } }, // Email começa com o termo
          { phone: { [Op.like]: `${term}%` } }, // Telefone começa com o termo
        ],
      },
      attributes: ["id", "name", "email", "phone"],
      order: [["name", "ASC"]],
    });

    return res.status(200).json({
      message: "Clientes encontrados com sucesso",
      customers: customers,
    });
  } catch (error) {
    console.error("Erro ao buscar clientes:", error);
    return res.status(500).json({
      message: "Erro ao buscar clientes",
      error: error.message,
    });
  }
});

// Mova a rota de batch delete para antes da rota com parâmetro
// Coloque esta rota ANTES de qualquer rota que use /customers/:id
router.delete("/customers/batch", auth, async (req, res) => {
  try {
    const { customerIds } = req.body;

    if (
      !customerIds ||
      !Array.isArray(customerIds) ||
      customerIds.length === 0
    ) {
      return res.status(400).json({
        message: "Lista de IDs de clientes inválida",
      });
    }

    const establishmentId = req.user.establishment;
    const ids = [...new Set(customerIds.map((customer) => String(customer?.id || "")).filter(Boolean))];
    if (!ids.length) {
      return res.status(400).json({ message: "Lista de IDs de clientes inválida" });
    }

    const transaction = await sequelize.transaction();
    let deletedCount = 0;
    try {
      const customers = await Custumers.findAll({
        where: { id: { [Op.in]: ids }, usersId: establishmentId },
        attributes: ["id"],
        transaction,
      });
      const ownedCustomerIds = customers.map((customer) => customer.id);
      if (ownedCustomerIds.length !== ids.length) {
        await transaction.rollback();
        return res.status(404).json({ message: "Um ou mais tutores não foram encontrados" });
      }

      const pets = await Pets.findAll({
        where: { custumerId: { [Op.in]: ownedCustomerIds }, usersId: establishmentId },
        attributes: ["id"],
        transaction,
      });
      const petIds = pets.map((pet) => pet.id);
      const appointments = await Appointment.findAll({
        where: {
          usersId: establishmentId,
          [Op.or]: [
            { customerId: { [Op.in]: ownedCustomerIds } },
            ...(petIds.length ? [{ petId: { [Op.in]: petIds } }] : []),
          ],
        },
        attributes: ["id", "financeId"],
        transaction,
      });
      const appointmentIds = appointments.map((appointment) => appointment.id);
      const sales = await Sales.findAll({
        where: {
          usersId: establishmentId,
          [Op.or]: [
            { custumerId: { [Op.in]: ownedCustomerIds } },
            ...(appointmentIds.length ? [{ appointmentId: { [Op.in]: appointmentIds } }] : []),
          ],
        },
        attributes: ["id"],
        transaction,
      });
      const saleIds = sales.map((sale) => sale.id);
      const appointmentPayments = appointmentIds.length
        ? await AppointmentPayment.findAll({
            where: { appointmentId: { [Op.in]: appointmentIds }, usersId: establishmentId },
            attributes: ["financeId"],
            transaction,
          })
        : [];
      const appointmentFinanceIds = getAppointmentFinanceIds(appointments, appointmentPayments);
      const saleFinance = appointmentIds.length || saleIds.length
        ? await Finance.findAll({
            where: {
              usersId: establishmentId,
              [Op.or]: [
                ...(saleIds.length ? [{ reference: { [Op.in]: saleIds.map(String) } }] : []),
                ...appointments.map((appointment) => ({ reference: `appointment:${appointment.id}` })),
                ...(appointmentIds.length ? [
                  { reference: { [Op.in]: appointmentIds.map((id) => `appointment_balance:${id}`) } },
                  { reference: { [Op.in]: appointmentIds.map((id) => `appointment_free:${id}`) } },
                ] : []),
              ],
            },
            attributes: ["id"],
            transaction,
          })
        : [];
      const saleFinanceIds = saleFinance.map((finance) => Number(finance.id));
      const relatedFinanceIds = [...new Set([...appointmentFinanceIds, ...saleFinanceIds])];

      if (saleIds.length) {
        await SaleItem.destroy({
          where: { saleId: { [Op.in]: saleIds }, usersId: establishmentId },
          transaction,
        });
      }
      if (appointmentIds.length) {
        if (relatedFinanceIds.length) {
          await ReconciliationMatch.destroy({
            where: { financeId: { [Op.in]: relatedFinanceIds }, usersId: establishmentId },
            transaction,
          });
        }
        await AppointmentStatusHistory.destroy({
          where: { appointmentId: { [Op.in]: appointmentIds }, usersId: establishmentId },
          transaction,
        });
        await AppointmentPayment.destroy({
          where: { appointmentId: { [Op.in]: appointmentIds }, usersId: establishmentId },
          transaction,
        });
        await AppointmentItem.destroy({
          where: { appointmentId: { [Op.in]: appointmentIds }, usersId: establishmentId },
          transaction,
        });
        await Appointment.destroy({
          where: { id: { [Op.in]: appointmentIds }, usersId: establishmentId },
          transaction,
        });
      }
      if (relatedFinanceIds.length) {
        await ReconciliationMatch.destroy({
          where: { financeId: { [Op.in]: relatedFinanceIds }, usersId: establishmentId },
          transaction,
        });
        await Finance.destroy({
          where: { id: { [Op.in]: relatedFinanceIds }, usersId: establishmentId },
          transaction,
        });
      }
      if (saleIds.length) {
        await Sales.destroy({
          where: { id: { [Op.in]: saleIds }, usersId: establishmentId },
          transaction,
        });
      }
      if (petIds.length) {
        await Belongings.destroy({ where: { petId: { [Op.in]: petIds } }, transaction });
        await Pets.destroy({
          where: { id: { [Op.in]: petIds }, usersId: establishmentId },
          transaction,
        });
      }
      deletedCount = await Custumers.destroy({
        where: { id: { [Op.in]: ownedCustomerIds }, usersId: establishmentId },
        transaction,
      });
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }

    return res.status(200).json({
      success: true,
      message: `${deletedCount} cliente(s) e seus dados relacionados removidos com sucesso`,
    });
  } catch (error) {
    console.error("Erro ao remover clientes:", error);
    return res.status(500).json({
      success: false,
      message: "Erro ao remover clientes e seus dados relacionados",
      error: error.message,
    });
  }
});
// Sumário de dívidas por cliente — uma única query em vez de N*M requisições
router.get("/customers/debt-summary", auth, async (req, res) => {
  try {
    const usersId = req.user.establishment || req.user.id;

    // IMPORTANTE: NÃO incluir "pago" aqui. Já vimos casos em que um Finance
    // pago "mais recente" sobrescrevia o pendente original na agregação por
    // reference (fix 2), fazendo a dívida sumir. O ponto de verdade para "está
    // devendo" é status pendente/atrasado — pago nunca deve entrar neste cálculo.
    const [allEntryFinances, pets] = await Promise.all([
      Finance.findAll({
        where: {
          usersId,
          type: "entrada",
          status: {
            [Op.in]: ["pendente", "atrasado"],
          },
        },
        attributes: ["id", "reference", "description", "category", "subCategory", "status", "amount", "grossAmount", "dueDate", "date", "createdAt", "updatedAt"],
      }),
      Pets.findAll({
        where: { usersId },
        attributes: ["custumerId", "name"],
      }),
    ]);

    const currentFinances = await keepOnlyCurrentAgendaFinanceRows(allEntryFinances, usersId);
    const openStatuses = new Set(["pendente", "atrasado"]);
    const currentAgendaFinances = currentFinances.filter(
      (item) => isAgendaFinanceRow(item) && openStatuses.has(String(item.status || "").toLowerCase()),
    );
    const allSaleFinances = allEntryFinances.filter(
      (item) => !isAgendaFinanceRow(item) && String(item.reference || "").trim(),
    );

    const pendingAppointmentFinanceIds = currentAgendaFinances
      .map((item) => item.id)
      .filter(Boolean);
    const latestTimestamp = (finance) =>
      Math.max(
        new Date(finance?.updatedAt || 0).getTime() || 0,
        new Date(finance?.createdAt || 0).getTime() || 0,
        Number(finance?.id || 0) || 0,
      );

    // Agregação por reference. Antes pegávamos só o "mais recente" e depois
    // filtrávamos por status === "pendente", o que tinha DOIS problemas:
    //   (a) descartava silenciosamente vendas com status "atrasado";
    //   (b) se uma race condition gerasse duas linhas para a mesma reference,
    //       a versão pendente podia mascarar uma versão paga (ou vice-versa).
    // Após o Fix 1, allEntryFinances já só traz pendente/atrasado — então
    // todo registro aqui representa dívida real. Mantemos um Finance por
    // reference (o mais recente, para metadados de data) e usamos TODAS as
    // references como pendentes — não filtramos mais por status === pendente.
    const latestSaleFinanceByReference = new Map();
    for (const finance of allSaleFinances) {
      const referenceKey = String(finance.reference || "").trim();
      if (!referenceKey) continue;
      const current = latestSaleFinanceByReference.get(referenceKey);
      if (!current || latestTimestamp(finance) >= latestTimestamp(current)) {
        latestSaleFinanceByReference.set(referenceKey, finance);
      }
    }
    const pendingSaleReferences = [...latestSaleFinanceByReference.keys()];

    const [pendingPayments, pendingSales] = await Promise.all([
      pendingAppointmentFinanceIds.length
        ? AppointmentPayment.findAll({
            where: {
              financeId: {
                [Op.in]: pendingAppointmentFinanceIds,
              },
            },
            attributes: ["id", "appointmentId", "financeId", "dueDate", "grossAmount"],
            include: [{
              model: Appointment,
              attributes: ["customerId", "date"],
              where: { usersId },
              required: true,
            }],
          })
        : Promise.resolve([]),
      pendingSaleReferences.length
        ? Sales.findAll({
            where: {
              usersId,
              id: {
                [Op.in]: pendingSaleReferences,
              },
            },
            attributes: ["id", "custumerId", "status"],
          })
        : Promise.resolve([]),
    ]);

    const summaryMap = {};
    const financeByReference = latestSaleFinanceByReference;
    const paymentByFinanceId = new Map(
      pendingPayments
        .filter((item) => item?.financeId)
        .map((item) => [Number(item.financeId), item]),
    );
    const appointmentsByFinanceId = pendingAppointmentFinanceIds.length
      ? await Appointment.findAll({
          where: {
            usersId,
            [Op.or]: [
              {
                financeId: {
                  [Op.in]: pendingAppointmentFinanceIds,
                },
              },
              {
                id: {
                  [Op.in]: currentAgendaFinances
                    .map((item) => parseAppointmentIdFromFinanceReference(item.reference))
                    .filter(Boolean),
                },
              },
            ],
          },
          attributes: ["id", "usersId", "customerId", "petId", "serviceId", "secondaryServiceId", "tertiaryServiceId", "date", "time", "financeId", "status", "package", "packageGroupId", "packageNumber", "packageMax"],
        })
      : [];
    const appointmentByFinanceId = new Map(
      appointmentsByFinanceId
        .filter((item) => item?.financeId)
        .map((item) => [Number(item.financeId), item]),
    );
    const appointmentById = new Map(
      appointmentsByFinanceId.map((item) => [String(item.id), item]),
    );
    const appointmentIdsFromBalanceRefs = [
      ...new Set(
        currentAgendaFinances
          .map((finance) => parseAppointmentIdFromFinanceReference(finance.reference))
          .filter(Boolean),
      ),
    ];
    const balanceSummaryByAppointmentId = new Map();
    for (const appointmentId of appointmentIdsFromBalanceRefs) {
      const appointment = appointmentById.get(String(appointmentId));
      if (!appointment) continue;
      const { summary } = await calculateAppointmentOutstandingSummary(appointment);
      balanceSummaryByAppointmentId.set(
        String(appointmentId),
        summary,
      );
    }
    const stalePaidBalanceAppointmentIds = new Set();

    // PROTEÇÃO ANTI-FANTASMA (refinada).
    //
    // Contexto: regra de negócio confirmada com o usuário — quando um
    // agendamento vai para "entregue", o cliente PODE ter pagado ou PODE
    // estar fiando. Não dá pra inferir só pelo Appointment.status.
    //
    // Critério usado aqui: para cada Finance pendente/atrasado cuja
    // reference é "appointment_payment:<id>", buscamos a AppointmentPayment
    // correspondente PELO id da reference (não pelo financeId — porque
    // pode estar dessincronizado). Se essa parcela já está marcada
    // status="pago" ou tem paidAt definido, o pagamento foi efetivamente
    // recebido e o Finance ficou pendente por bug de sync — esse SIM é
    // fantasma comprovado e pode ser ocultado. Caso contrário (parcela
    // pendente ou ausente), o cliente está realmente devendo (fiou) e
    // permanece no relatório de devedores.
    const parseAppointmentPaymentIdFromRef = (reference) => {
      const raw = String(reference || "").trim();
      const [prefix, paymentId] = raw.split(":");
      return prefix === "appointment_payment" && paymentId ? paymentId : null;
    };
    const paymentIdsFromFinanceRefs = [
      ...new Set(
        currentAgendaFinances
          .map((finance) => parseAppointmentPaymentIdFromRef(finance.reference))
          .filter(Boolean),
      ),
    ];
    const paymentsByOwnId = new Map();
    if (paymentIdsFromFinanceRefs.length) {
      const realPayments = await AppointmentPayment.findAll({
        where: {
          usersId,
          id: { [Op.in]: paymentIdsFromFinanceRefs },
        },
        attributes: ["id", "status", "paidAt"],
      });
      for (const p of realPayments) paymentsByOwnId.set(String(p.id), p);
    }
    const isPaymentAlreadySettled = (paymentRow) => {
      if (!paymentRow) return false;
      const status = String(paymentRow.status || "").trim().toLowerCase();
      if (status === "pago") return true;
      if (paymentRow.paidAt) return true;
      return false;
    };

    // FILTRO DE VENCIMENTO — regra de negócio confirmada com o usuário:
    // devedor é quem tem dueDate <= HOJE. Agendamentos futuros (mesmo com
    // Finance criado preventivamente) NÃO são dívida — o cliente nem
    // recebeu o serviço ainda. Usa timezone America/Sao_Paulo para evitar
    // off-by-one em chamadas perto da meia-noite.
    const todayStr = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "America/Sao_Paulo",
    }).format(new Date()); // "YYYY-MM-DD"
    const extractDateOnly = (value) => {
      if (!value) return "";
      const raw = String(value);
      if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
      const parsed = new Date(raw);
      if (Number.isNaN(parsed.getTime())) return "";
      return parsed.toISOString().slice(0, 10);
    };
    const isOverdueOrDueToday = (rawDueDate) => {
      const ds = extractDateOnly(rawDueDate);
      if (!ds) return true; // sem dueDate: assume devido (defensivo)
      return ds <= todayStr;
    };

    // DEDUPLICAÇÃO — em produção encontramos Finance duplicados (mesma
    // reference + valor + dueDate) gerados por re-sync. Aqui só contamos
    // um Finance por chave canônica: prefere o de maior id (mais recente).
    const dedupKey = (finance) =>
      [
        String(finance.reference || "").trim().toLowerCase(),
        extractDateOnly(finance.dueDate),
        Number(finance.grossAmount || finance.amount || 0).toFixed(2),
      ].join("|");

    for (const finance of currentAgendaFinances) {
      const payment = paymentByFinanceId.get(Number(finance.id)) || null;
      const appointment =
        appointmentByFinanceId.get(Number(finance.id)) ||
        appointmentById.get(String(parseAppointmentIdFromFinanceReference(finance.reference) || "")) ||
        payment?.Appointment ||
        null;
      const customerId = String(appointment?.customerId || "");
      if (!customerId) continue;

      // Vencimento futuro não é dívida.
      if (!isOverdueOrDueToday(finance.dueDate || appointment?.date)) continue;

      // Anti-fantasma: se este Finance espelha uma AppointmentPayment
      // específica e essa parcela já está paga, é resíduo de sync — pula.
      const refPaymentId = parseAppointmentPaymentIdFromRef(finance.reference);
      if (refPaymentId) {
        const realPayment = paymentsByOwnId.get(String(refPaymentId));
        if (isPaymentAlreadySettled(realPayment)) continue;
      }
      const balanceAppointmentId = parseAppointmentIdFromFinanceReference(finance.reference);
      if (balanceAppointmentId) {
        const balanceSummary = balanceSummaryByAppointmentId.get(String(balanceAppointmentId));
        if (
          balanceSummary &&
          Number(balanceSummary.total || 0) > 0 &&
          (String(balanceSummary.financialStatus || "").toLowerCase() === "pago" ||
            Number(balanceSummary.balance || 0) <= 0.009)
        ) {
          stalePaidBalanceAppointmentIds.add(String(balanceAppointmentId));
          continue;
        }
      }

      if (!summaryMap[customerId]) {
        summaryMap[customerId] = { amount: 0, latestPurchaseDate: "", petNames: [], _seenKeys: new Set() };
      }
      // Deduplicação: ignora Finance com a mesma chave canônica.
      const key = dedupKey(finance);
      if (summaryMap[customerId]._seenKeys.has(key)) continue;
      summaryMap[customerId]._seenKeys.add(key);

      summaryMap[customerId].amount += Number(finance.grossAmount || finance.amount || 0);
      const d = finance.dueDate || finance.date || payment?.dueDate || appointment?.date || "";
      if (d && d > (summaryMap[customerId].latestPurchaseDate || "")) summaryMap[customerId].latestPurchaseDate = d;
    }

    if (stalePaidBalanceAppointmentIds.size) {
      Promise.allSettled(
        [...stalePaidBalanceAppointmentIds].map((appointmentId) =>
          syncAppointmentFinance(appointmentId),
        ),
      ).catch(() => null);
    }

    for (const sale of pendingSales) {
      if (String(sale.status || "").trim().toLowerCase() === "pago") continue;
      const customerId = String(sale.custumerId || "");
      if (!customerId) continue;
      const finance = financeByReference.get(String(sale.id || ""));
      // Mesma regra para vendas: vencimento futuro não é dívida.
      if (!isOverdueOrDueToday(finance?.dueDate || finance?.date)) continue;

      if (!summaryMap[customerId]) {
        summaryMap[customerId] = { amount: 0, latestPurchaseDate: "", petNames: [], _seenKeys: new Set() };
      }
      const saleKey = `sale|${String(sale.id || "")}`;
      if (summaryMap[customerId]._seenKeys.has(saleKey)) continue;
      summaryMap[customerId]._seenKeys.add(saleKey);

      summaryMap[customerId].amount += Number(finance?.grossAmount || finance?.amount || 0);
      const d = finance?.dueDate || finance?.date || finance?.createdAt || "";
      if (d && d > (summaryMap[customerId].latestPurchaseDate || "")) summaryMap[customerId].latestPurchaseDate = d;
    }

    for (const pet of pets) {
      const customerId = String(pet.custumerId || "");
      if (!customerId || !summaryMap[customerId] || !pet.name) continue;
      if (!summaryMap[customerId].petNames.includes(pet.name)) summaryMap[customerId].petNames.push(pet.name);
    }

    const debtorIds = Object.keys(summaryMap);
    if (debtorIds.length) {
      const debtors = await Custumers.findAll({
        where: { id: { [Op.in]: debtorIds }, usersId },
        attributes: ["id", "name", "phone"],
      });
      for (const customer of debtors) {
        const key = String(customer.id);
        if (!summaryMap[key]) continue;
        summaryMap[key].customerName = customer.name || "Tutor sem nome";
        summaryMap[key].phone = customer.phone || "";
      }
    }

    // Remove _seenKeys (Set interno de dedup) antes de responder.
    for (const k of Object.keys(summaryMap)) {
      if (summaryMap[k]?._seenKeys) delete summaryMap[k]._seenKeys;
    }

    return res.status(200).json({ message: "Sumário calculado com sucesso", data: summaryMap });
  } catch (error) {
    console.error("Erro ao calcular sumário de dívidas:", error);
    return res.status(500).json({ message: "Erro ao calcular sumário de dívidas", error: error.message });
  }
});

// =============================================================================
// BAIXA EM LOTE — listar pendências de um cliente e quitar várias de uma vez
// =============================================================================
//
// Casos de uso resolvidos:
// - Cliente fiou várias visitas e veio pagar tudo de uma vez em dinheiro.
// - Operador esqueceu de baixar pagamentos antigos e precisa zerar de uma vez.
//
// Endpoints:
// - GET  /customers/:id/pending-finances  → lista todas as pendências
//        do cliente (parcelas, saldos, vendas), com dueDate <= hoje
// - POST /customers/:id/settle-finances   → quita as pendências escolhidas

router.get("/customers/:id/pending-finances", auth, async (req, res) => {
  try {
    const usersId = req.user.establishment || req.user.id;
    const customerId = String(req.params.id || "").trim();
    if (!customerId) {
      return res.status(400).json({ message: "customerId é obrigatório" });
    }

    // 1) Todos Finance pendente/atrasado do tenant. Depois aplicamos a mesma
    // limpeza usada em /customers/debt-summary para o modal nunca mostrar
    // pendencias que a busca principal ja descartou como duplicadas/legadas.
    const rawFinances = await Finance.findAll({
      where: {
        usersId,
        type: "entrada",
        status: { [Op.in]: ["pendente", "atrasado"] },
      },
      attributes: ["id", "reference", "description", "category", "subCategory", "status", "amount", "grossAmount", "dueDate", "date", "createdAt", "updatedAt"],
      order: [["dueDate", "ASC"], ["id", "ASC"]],
    });
    const finances = await keepOnlyCurrentAgendaFinanceRows(rawFinances, usersId);

    if (!finances.length) {
      return res.status(200).json({ message: "Sem pendências", data: { customerId, items: [], total: 0 } });
    }

    // 2) Resolvedores: appointment_payment → AppointmentPayment → Appointment.customerId
    //                 appointment_balance/free:<apptId> → Appointment.customerId
    //                 sale <uuid> → Sales.custumerId
    const parsePid = (ref) => {
      const [p, id] = String(ref || "").trim().split(":");
      return p === "appointment_payment" && id ? id : null;
    };
    const parseAid = (ref) => {
      const [p, id] = String(ref || "").trim().split(":");
      return (p === "appointment_balance" || p === "appointment_free") && id ? id : null;
    };

    const paymentIds = [...new Set(finances.map((f) => parsePid(f.reference)).filter(Boolean))];
    const payments = paymentIds.length
      ? await AppointmentPayment.findAll({
          where: { usersId, id: { [Op.in]: paymentIds } },
          attributes: ["id", "appointmentId", "status", "paidAt"],
        })
      : [];
    const paymentById = new Map(payments.map((p) => [String(p.id), p]));

    const apptIds = [
      ...new Set([
        ...finances.map((f) => parseAid(f.reference)).filter(Boolean),
        ...payments.map((p) => String(p.appointmentId)).filter(Boolean),
      ]),
    ];
    const appts = apptIds.length
      ? await Appointment.findAll({
          where: { usersId, id: { [Op.in]: apptIds } },
          attributes: ["id", "usersId", "customerId", "petId", "serviceId", "secondaryServiceId", "tertiaryServiceId", "date", "time", "status", "package", "packageGroupId", "packageNumber", "packageMax"],
        })
      : [];
    const apptById = new Map(appts.map((a) => [String(a.id), a]));

    // Sales do cliente (mais barato que carregar todas)
    const sales = await Sales.findAll({
      where: { usersId, custumerId: customerId },
      attributes: ["id", "status"],
    });
    const saleIds = new Set(sales.map((s) => String(s.id)));
    const paidSaleIds = new Set(
      sales
        .filter((sale) => String(sale.status || "").trim().toLowerCase() === "pago")
        .map((sale) => String(sale.id)),
    );

    const todayStr = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "America/Sao_Paulo",
    }).format(new Date());
    const extractDateOnly = (value) => {
      if (!value) return "";
      const raw = String(value);
      if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
      const parsed = new Date(raw);
      if (Number.isNaN(parsed.getTime())) return "";
      return parsed.toISOString().slice(0, 10);
    };

    const seenKeys = new Set();
    const balanceSummaryCache = new Map();
    const items = [];
    for (const f of finances) {
      let resolvedCustomerId = null;
      let kind = "outro";
      let appointmentId = null;
      let appointmentDate = null;
      let paymentRowId = null;

      const pid = parsePid(f.reference);
      if (pid) {
        const p = paymentById.get(String(pid));
        if (p) {
          // pula parcela já marcada como paga (anti-fantasma)
          if (String(p.status || "").toLowerCase() === "pago" || p.paidAt) continue;
          kind = "appointment_payment";
          paymentRowId = String(p.id);
          appointmentId = String(p.appointmentId);
          const a = apptById.get(appointmentId);
          if (a) {
            resolvedCustomerId = String(a.customerId);
            appointmentDate = a.date;
          }
        }
      }
      if (!resolvedCustomerId) {
        const aid = parseAid(f.reference);
        if (aid) {
          appointmentId = aid;
          const a = apptById.get(aid);
          if (a) {
            kind = String(f.reference).split(":")[0]; // appointment_balance | appointment_free
            resolvedCustomerId = String(a.customerId);
            appointmentDate = a.date;
          }
        }
      }
      if (!resolvedCustomerId && saleIds.has(String(f.reference))) {
        if (paidSaleIds.has(String(f.reference))) continue;
        kind = "sale";
        resolvedCustomerId = customerId;
      }

      if (resolvedCustomerId !== customerId) continue;

      if ((kind === "appointment_balance" || kind === "appointment_free") && appointmentId) {
        let balanceSummary = balanceSummaryCache.get(appointmentId);
        if (!balanceSummary) {
          const appointment = apptById.get(appointmentId);
          if (appointment) {
            balanceSummary = (await calculateAppointmentOutstandingSummary(appointment)).summary;
            balanceSummaryCache.set(appointmentId, balanceSummary);
          }
        }
        if (balanceSummary && Number(balanceSummary.balance || 0) <= 0.009) continue;
      }

      const dueDateStr = extractDateOnly(f.dueDate || appointmentDate || f.date);
      if (dueDateStr && dueDateStr > todayStr) continue; // futuro não é pendência

      const dedupKey = [
        String(f.reference || "").trim().toLowerCase(),
        dueDateStr,
        Number(f.grossAmount || f.amount || 0).toFixed(2),
      ].join("|");
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);

      items.push({
        financeId: f.id,
        kind,
        description: f.description,
        status: f.status,
        amount: Number(f.amount || 0),
        grossAmount: Number(f.grossAmount || f.amount || 0),
        dueDate: dueDateStr || extractDateOnly(f.date),
        appointmentId,
        appointmentDate,
        appointmentPaymentId: paymentRowId,
        saleId: kind === "sale" ? String(f.reference) : null,
      });
    }

    const total = items.reduce((s, i) => s + i.grossAmount, 0);
    return res.status(200).json({
      message: "Pendências listadas",
      data: { customerId, items, total, count: items.length },
    });
  } catch (error) {
    console.error("Erro ao listar pendências:", error);
    return res.status(500).json({ message: "Erro ao listar pendências", error: error.message });
  }
});

router.post("/customers/:id/settle-finances", auth, async (req, res) => {
  const t = await sequelize.transaction();
  const appointmentIdsToSync = new Set();
  try {
    const usersId = req.user.establishment || req.user.id;
    const customerId = String(req.params.id || "").trim();
    const { financeIds = [], paymentMethod = "Dinheiro", paidAt = null, notes = "" } = req.body || {};

    if (!customerId) {
      await t.rollback();
      return res.status(400).json({ message: "customerId é obrigatório" });
    }
    if (!Array.isArray(financeIds) || financeIds.length === 0) {
      await t.rollback();
      return res.status(400).json({ message: "Envie financeIds: array de ids a quitar" });
    }

    const paidAtDate = paidAt ? new Date(paidAt) : new Date();
    if (Number.isNaN(paidAtDate.getTime())) {
      await t.rollback();
      return res.status(400).json({ message: "paidAt inválido" });
    }

    // 1) Carrega os Finances solicitados, do tenant correto, pendentes ainda
    const finances = await Finance.findAll({
      where: {
        id: { [Op.in]: financeIds.map(Number).filter(Boolean) },
        usersId,
        type: "entrada",
        status: { [Op.in]: ["pendente", "atrasado"] },
      },
      transaction: t,
    });

    if (!finances.length) {
      await t.rollback();
      return res.status(404).json({ message: "Nenhum Finance pendente encontrado com esses ids" });
    }

    const parseAppointmentPaymentId = (reference) => {
      const [prefix, refId] = String(reference || "").trim().split(":");
      return prefix === "appointment_payment" && refId ? refId : null;
    };
    const parseAppointmentId = (reference) => {
      const [prefix, refId] = String(reference || "").trim().split(":");
      return (prefix === "appointment_balance" || prefix === "appointment_free") && refId ? refId : null;
    };

    // 2) Para cada Finance, identifica e atualiza o pago.
    let settledCount = 0;
    let settledAmount = 0;
    const settledPaymentIds = [];
    const settledSaleIds = [];
    const settledFinanceIds = [];

    for (const f of finances) {
      const referenceStr = String(f.reference || "").trim();
      const [prefix, refId] = referenceStr.split(":");
      let resolvedAppointment = null;
      let resolvedPayment = null;
      let resolvedSale = null;

      const paymentId = parseAppointmentPaymentId(referenceStr);
      if (paymentId) {
        resolvedPayment = await AppointmentPayment.findOne({
          where: { id: paymentId, usersId },
          transaction: t,
        });
        if (resolvedPayment) {
          resolvedAppointment = await Appointment.findOne({
            where: { id: resolvedPayment.appointmentId, usersId, customerId },
            transaction: t,
          });
        }
      }

      const appointmentId = parseAppointmentId(referenceStr);
      if (!resolvedAppointment && appointmentId) {
        resolvedAppointment = await Appointment.findOne({
          where: { id: appointmentId, usersId, customerId },
          transaction: t,
        });
      }

      if (referenceStr && !referenceStr.startsWith("appointment")) {
        resolvedSale = await Sales.findOne({
          where: { id: referenceStr, usersId, custumerId: customerId },
          transaction: t,
        });
      }

      if (referenceStr.startsWith("appointment") && !resolvedAppointment) {
        continue;
      }

      if (!referenceStr.startsWith("appointment") && !resolvedSale) {
        continue;
      }

      if (resolvedSale && String(resolvedSale.status || "").trim().toLowerCase() === "pago") {
        await f.update({ status: "pago" }, { transaction: t });
        settledFinanceIds.push(f.id);
        continue;
      }

      if (resolvedPayment && isAppointmentPaymentSettled(resolvedPayment)) {
        continue;
      }

      if (!isDueTodayOrPast(f.dueDate || f.date, resolvedAppointment?.date)) {
        continue;
      }

      // Atualiza Finance
      await f.update(
        {
          status: "pago",
          paymentMethod: paymentMethod || f.paymentMethod || "Dinheiro",
          date: paidAtDate,
          ...(notes ? { notes: `${f.notes ? f.notes + " | " : ""}${notes}` } : {}),
        },
        { transaction: t },
      );
      settledFinanceIds.push(f.id);
      settledAmount += Number(f.grossAmount || f.amount || 0);
      settledCount += 1;

      // Se for parcela de agendamento, atualiza AppointmentPayment também
      if (prefix === "appointment_payment" && refId) {
        const payment = resolvedPayment || await AppointmentPayment.findOne({
          where: { id: refId, usersId },
          transaction: t,
        });
        if (payment) {
          await payment.update(
            {
              status: "pago",
              paidAt: paidAtDate,
              paymentMethod: paymentMethod || payment.paymentMethod || "Dinheiro",
            },
            { transaction: t },
          );
          settledPaymentIds.push(payment.id);
          appointmentIdsToSync.add(String(payment.appointmentId));
        }
      }

      // Se for saldo de agendamento, transforma a baixa em uma linha real de
      // pagamento vinculada ao mesmo Finance. O sync converte a referencia
      // appointment_balance:* para appointment_payment:* e zera o saldo do
      // agendamento em toda a agenda/historico.
      if ((prefix === "appointment_balance" || prefix === "appointment_free") && resolvedAppointment) {
        const amount = Number(f.grossAmount || f.amount || 0) || 0;
        const existingPayment = await AppointmentPayment.findOne({
          where: {
            usersId,
            financeId: f.id,
          },
          transaction: t,
        });
        const paymentPayload = {
          appointmentId: resolvedAppointment.id,
          usersId,
          dueDate: paidAtDate.toISOString().slice(0, 10),
          paymentMethod: paymentMethod || f.paymentMethod || "Dinheiro",
          details: notes || f.notes || "Baixa registrada em lote",
          amount,
          grossAmount: amount,
          feePercentage: Number(f.feePercentage || 0) || 0,
          feeAmount: Number(f.feeAmount || 0) || 0,
          netAmount: Number(f.netAmount || f.grossAmount || f.amount || 0) || amount,
          status: "pago",
          paidAt: paidAtDate,
          financeId: f.id,
          createdBy: f.createdBy || req.user.id,
        };

        const payment = existingPayment
          ? await existingPayment.update(paymentPayload, { transaction: t })
          : await AppointmentPayment.create(paymentPayload, { transaction: t });

        settledPaymentIds.push(payment.id);
        appointmentIdsToSync.add(String(resolvedAppointment.id));
      }

      // Se for venda, atualiza Sales
      if (resolvedSale) {
        await resolvedSale.update({ status: "pago" }, { transaction: t });
        settledSaleIds.push(resolvedSale.id);
      }
    }

    if (!settledCount) {
      await t.rollback();
      return res.status(404).json({ message: "Nenhuma pendência selecionada pertence a este cliente" });
    }

    await t.commit();

    for (const appointmentId of appointmentIdsToSync) {
      try {
        await syncAppointmentFinance(appointmentId);
      } catch (syncError) {
        console.error("Erro ao ressincronizar baixa em lote:", appointmentId, syncError);
      }
    }

    return res.status(200).json({
      message: "Baixa em lote concluída",
      data: {
        customerId,
        paymentMethod: paymentMethod || "Dinheiro",
        paidAt: paidAtDate.toISOString(),
        settledCount,
        settledAmount,
        settledFinanceIds,
        settledPaymentIds,
        settledSaleIds,
      },
    });
  } catch (error) {
    try { await t.rollback(); } catch (_) {}
    console.error("Erro ao baixar pagamentos em lote:", error);
    return res.status(500).json({ message: "Erro ao baixar pagamentos em lote", error: error.message });
  }
});

// Rota para adicionar um novo cliente
router.post("/customers", auth, async (req, res) => {
  try {
    const {
      name,
      email,
      phone,
      address,
      city,
      bairro,
      state,
      complement,
      observation,
      birthDate,
      cpf,
      grupo,
      profissao,
      rg,
      status = true, // Valor padrão true
      taxiDogNotifications,
    } = req.body;

    let formattedBirthDateCreate = null;
    if (birthDate) {
      formattedBirthDateCreate = birthDate.includes("T")
        ? birthDate
        : `${birthDate}T12:00:00.000Z`;
    }

    // Cria o novo cliente
    const customer = await Custumers.create({
      usersId: req.user.establishment, // ID do usuário logado
      name: typeof name === "string" ? name.replace(/\s+/g, " ").trim() : name,
      email,
      phone,
      address,
      city,
      bairro: bairro || null,
      state,
      complement,
      grupo: grupo || null,
      profissao: profissao || null,
      rg: rg || null,
      observation,
      birthDate: formattedBirthDateCreate,
      cpf: cpf || null,
      status,
      taxiDogNotifications: taxiDogNotifications || {},
    });

    logActivity({
      req,
      modulo: "clientes",
      acao: "customer_created",
      descricao: `Cliente cadastrado: ${customer.name}`,
      entidadeTipo: "customer",
      entidadeId: customer.id,
      metadata: { name: customer.name, hasPhone: !!phone, hasEmail: !!email },
    });

    return res.status(201).json({
      message: "Cliente cadastrado com sucesso",
      customer,
    });
  } catch (error) {
    console.error(error);
    logActivity({
      req,
      modulo: "clientes",
      acao: "save_error",
      descricao: `Erro ao cadastrar cliente: ${error.message}`,
      metadata: { error: error.name },
    });
    return res.status(500).json({ error: "Erro ao cadastrar cliente" });
  }
});

router.get("/customers/:id", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const customer = await Custumers.findOne({
      where: {
        id: id,
        usersId: req.user.establishment, // Garante que o cliente pertence ao estabelecimento do usuário logado
      },
    });

    if (!customer) {
      return res.status(404).json({
        success: false,
        message:
          "Cliente não encontrado ou não pertence a este estabelecimento.",
      });
    }

    // Opcional: Buscar pets associados se necessário nesta visualização específica
    const pets = await Pets.findAll({
      where: { custumerId: customer.id },
    });

    return res.status(200).json({
      success: true,
      message: "Cliente encontrado com sucesso.",
      data: {
        ...customer.toJSON(),
        pets, // Inclui os pets na resposta
      },
    });
  } catch (error) {
    console.error("Erro ao buscar cliente por ID:", error);
    return res.status(500).json({
      success: false,
      message: "Erro ao buscar cliente",
      error: error.message,
    });
  }
});

// Rota para listar todos os clientes
router.get("/customers", auth, async (req, res) => {
  try {
    const includePets = !["0", "false", "no"].includes(
      String(req.query.includePets || "true").trim().toLowerCase(),
    );
    const customers = await Custumers.findAll({
      where: { usersId: req.user.establishment },
      order: [["name", "ASC"]],
    });

    const customerIds = customers.map((customer) => customer.id);
    const pets =
      includePets && customerIds.length
        ? await Pets.findAll({
            where: {
              usersId: req.user.establishment,
              custumerId: { [Op.in]: customerIds },
            },
            order: [["name", "ASC"]],
          })
        : [];

    const petsByCustomerId = includePets
      ? pets.reduce((accumulator, pet) => {
          const key = String(pet.custumerId || "");
          if (!accumulator[key]) {
            accumulator[key] = [];
          }
          accumulator[key].push(pet);
          return accumulator;
        }, {})
      : {};

    const customersWithPets = customers.map((customer) => ({
      ...customer.toJSON(),
      pets: includePets ? petsByCustomerId[String(customer.id)] || [] : [],
    }));

    return res.status(200).json({
      message: "Clientes encontrados com sucesso",
      data: customersWithPets,
    });
  } catch (error) {
    console.error("Erro ao buscar clientes:", error);
    return res.status(500).json({
      message: "Erro ao buscar clientes",
      error: error.message,
    });
  }
});

//Rota para listar dados usuario
router.get("/custumer/:id", auth, async (req, res) => {
  const id = req.params.id;
  try {
    const custumer = await Custumers.findOne({
      where: { usersId: req.user.establishment, id },
      order: [["name", "ASC"]],
    });

    return res.status(200).json(custumer);
  } catch (error) {
    console.error("Erro ao buscar clientes:", error);
    return res.status(500).json({
      message: "Erro ao buscar clientes",
      error: error.message,
    });
  }
});

// Rota para atualizar um cliente
router.put("/customers", auth, async (req, res) => {
  try {
    const {
      name,
      email,
      phone,
      address,
      city,
      bairro,
      state,
      complement,
      observation,
      id,
      birthDate,
      cpf,
      grupo,
      profissao,
      rg,
      status,
      taxiDogNotifications,
      logisticsRegionId,
    } = req.body;

    console.log("Data recebida:", birthDate); // Debug

    // Verifica se o cliente existe e pertence ao estabelecimento
    const customer = await Custumers.findOne({
      where: {
        id,
        usersId: req.user.establishment,
      },
    });

    if (!customer) {
      return res.status(404).json({
        message: "Cliente não encontrado",
      });
    }

    // Se um novo email foi fornecido, verifica se já existe
    if (email && email !== customer.email) {
      const existingCustomer = await Custumers.findOne({
        where: { email },
      });

      if (existingCustomer) {
        return res.status(400).json({
          message: "Email já cadastrado",
        });
      }
    }

    // Trata a data de nascimento
    let formattedBirthDate = null;
    if (birthDate) {
      // Se a data vier como string ISO, mantém como está
      if (birthDate.includes("T")) {
        formattedBirthDate = birthDate;
      } else {
        // Caso contrário, adiciona o horário padrão (meio-dia) para evitar problemas de fuso horário
        formattedBirthDate = `${birthDate}T12:00:00.000Z`;
      }
    }

    // Atualiza os dados do cliente
    const trimmedName =
      typeof name === "string" ? name.replace(/\s+/g, " ").trim() : name;
    const updateData = {
      name: trimmedName || customer.name,
      email: email || customer.email,
      phone: phone || customer.phone,
      address: address || customer.address,
      city: city || customer.city,
      state: state || customer.state,
      complement: complement || customer.complement,
      observation: observation || customer.observation,
      birthDate: formattedBirthDate, // Usa a data formatada
      cpf: cpf || customer.cpf,
      status: status !== undefined ? status : customer.status,
    };

    // Include optional new fields
    if (bairro !== undefined) updateData.bairro = bairro || customer.bairro;
    if (grupo !== undefined) updateData.grupo = grupo || customer.grupo;
    if (profissao !== undefined)
      updateData.profissao = profissao || customer.profissao;
    if (rg !== undefined) updateData.rg = rg || customer.rg;
    if (taxiDogNotifications !== undefined) updateData.taxiDogNotifications = taxiDogNotifications || {};
    if (logisticsRegionId !== undefined) updateData.logisticsRegionId = logisticsRegionId || null;

    console.log("Data formatada:", formattedBirthDate); // Debug

    await customer.update(updateData);

    // Busca o cliente atualizado para confirmar os dados
    const updatedCustomer = await Custumers.findByPk(id);
    console.log("Data salva:", updatedCustomer.birthDate); // Debug

    logActivity({
      req,
      modulo: "clientes",
      acao: "customer_updated",
      descricao: `Cliente atualizado: ${updatedCustomer.name}`,
      entidadeTipo: "customer",
      entidadeId: updatedCustomer.id,
    });

    return res.status(200).json({
      message: "Cliente atualizado com sucesso",
      data: updatedCustomer,
    });
  } catch (error) {
    console.error("Erro ao atualizar cliente:", error);
    logActivity({
      req,
      modulo: "clientes",
      acao: "save_error",
      descricao: `Erro ao atualizar cliente: ${error.message}`,
      metadata: { error: error.name },
    });
    return res.status(500).json({
      message: "Erro ao atualizar cliente",
      error: error.message,
    });
  }
});

router.get("/birthdays/debug", auth, async (req, res) => {
  try {
    const { Sequelize: Seq } = await import("sequelize");
    const totalCustomers = await Custumers.count({
      where: { usersId: req.user.establishment },
    });
    const customersWithBirthDate = await Custumers.count({
      where: { usersId: req.user.establishment, birthDate: { [Op.not]: null } },
    });
    const totalPets = await Pets.count({
      where: { usersId: req.user.establishment },
    });
    const petsWithBirthdate = await Pets.count({
      where: { usersId: req.user.establishment, birthdate: { [Op.not]: null } },
    });
    const sampleCustomers = await Custumers.findAll({
      where: { usersId: req.user.establishment, birthDate: { [Op.not]: null } },
      attributes: ["id", "name", "birthDate"],
      limit: 5,
    });
    const samplePets = await Pets.findAll({
      where: { usersId: req.user.establishment, birthdate: { [Op.not]: null } },
      attributes: ["id", "name", "birthdate"],
      limit: 5,
    });
    return res.status(200).json({
      establishment: req.user.establishment,
      totalCustomers,
      customersWithBirthDate,
      totalPets,
      petsWithBirthdate,
      sampleCustomers,
      samplePets,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.get("/birthdays", auth, async (req, res) => {
  try {
    const requestedDate = String(req.query.date || "").trim();
    const requestedParts = requestedDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const requestedDateValue = requestedParts
      ? new Date(Date.UTC(Number(requestedParts[1]), Number(requestedParts[2]) - 1, Number(requestedParts[3])))
      : null;
    const isValidRequestedDate = !requestedDate || (
      requestedDateValue &&
      requestedDateValue.getUTCFullYear() === Number(requestedParts[1]) &&
      requestedDateValue.getUTCMonth() + 1 === Number(requestedParts[2]) &&
      requestedDateValue.getUTCDate() === Number(requestedParts[3])
    );
    if (!isValidRequestedDate) {
      return res.status(400).json({ message: "Informe uma data valida para consultar os aniversariantes." });
    }

    const saoPauloDateParts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Sao_Paulo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const saoPauloDateMap = Object.fromEntries(saoPauloDateParts.map((part) => [part.type, part.value]));
    const saoPauloToday = `${saoPauloDateMap.year}-${saoPauloDateMap.month}-${saoPauloDateMap.day}`;
    const referenceDate = requestedDate || saoPauloToday;
    const [, referenceMonth, referenceDay] = referenceDate.split("-").map(Number);
    const currentMonth = referenceMonth;
    const currentDay = referenceDay;
    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    console.log(`[birthdays] establishment=${req.user.establishment} month=${currentMonth} day=${currentDay}`);

    const birthMonthFilter = Sequelize.literal(
      `EXTRACT(MONTH FROM "birthDate") = ${Number(currentMonth)}`,
    );
    const birthDayFilter = Sequelize.literal(
      `EXTRACT(DAY FROM "birthDate") = ${Number(currentDay)}`,
    );
    const petBirthMonthFilter = Sequelize.literal(
      `EXTRACT(MONTH FROM "birthdate") = ${Number(currentMonth)}`,
    );
    const petBirthDayFilter = Sequelize.literal(
      `EXTRACT(DAY FROM "birthdate") = ${Number(currentDay)}`,
    );

    const customersOfTheDay = await Custumers.findAll({
      where: {
        usersId: req.user.establishment,
        birthDate: { [Op.not]: null },
        [Op.and]: [birthMonthFilter, birthDayFilter],
      },
      attributes: ["id", "name", "email", "phone", "birthDate"],
      order: [["name", "ASC"]],
    });

    const customersOfTheMonth = await Custumers.findAll({
      where: {
        usersId: req.user.establishment,
        birthDate: { [Op.not]: null },
        [Op.and]: [birthMonthFilter],
      },
      attributes: ["id", "name", "email", "phone", "birthDate"],
      order: [["name", "ASC"]],
    });

    const petsOfTheDay = await Pets.findAll({
      where: {
        usersId: req.user.establishment,
        birthdate: { [Op.not]: null },
        [Op.and]: [petBirthMonthFilter, petBirthDayFilter],
      },
      attributes: ["id", "name", "birthdate", "custumerId"],
      order: [["name", "ASC"]],
    });

    const petsOfTheMonth = await Pets.findAll({
      where: {
        usersId: req.user.establishment,
        birthdate: { [Op.not]: null },
        [Op.and]: [petBirthMonthFilter],
      },
      attributes: ["id", "name", "birthdate", "custumerId"],
      order: [["name", "ASC"]],
    });

    const customerIds = [
      ...new Set(
        [...petsOfTheDay, ...petsOfTheMonth]
          .map((pet) => String(pet.custumerId || "").trim())
          .filter((id) => uuidPattern.test(id)),
      ),
    ];

    const petOwners = customerIds.length
      ? await Custumers.findAll({
          where: {
            id: { [Op.in]: customerIds },
            usersId: req.user.establishment,
          },
          attributes: ["id", "name", "phone"],
        })
      : [];

    const ownerMap = {};
    petOwners.forEach((owner) => {
      ownerMap[owner.id] = {
        name: owner.name,
        phone: owner.phone,
      };
    });

    const formatCustomers = (customers) =>
      customers.map((customer) => ({
        id: customer.id,
        name: customer.name,
        email: customer.email,
        phone: customer.phone,
        birthDate: customer.birthDate,
      }));

    const formatPets = (pets) =>
      pets.map((pet) => ({
        id: pet.id,
        name: pet.name,
        birthDate: pet.birthdate,
        custumerId: pet.custumerId,
        customerName: ownerMap[pet.custumerId]?.name || "Tutor nao encontrado",
        customerPhone: ownerMap[pet.custumerId]?.phone || "",
      }));

    console.log(`[birthdays] results: customers=${customersOfTheDay.length} monthCustomers=${customersOfTheMonth.length} pets=${petsOfTheDay.length} monthPets=${petsOfTheMonth.length}`);

    return res.status(200).json({
      message: "Aniversariantes encontrados com sucesso",
      data: {
        referenceDate,
        customers: formatCustomers(customersOfTheDay),
        pets: formatPets(petsOfTheDay),
        monthCustomers: formatCustomers(customersOfTheMonth),
        monthPets: formatPets(petsOfTheMonth),
      },
    });
  } catch (error) {
    console.error("Erro ao buscar aniversariantes:", error);
    return res.status(500).json({
      message: "Erro ao buscar aniversariantes",
      error: error.message,
    });
  }
});
// Rota para obter dados consolidados do cliente
router.get("/customer-data/:customerId", auth, async (req, res) => {
  try {
    const customerId = req.params.customerId;

    // Verifica se o cliente existe e pertence ao estabelecimento
    const customer = await Custumers.findOne({
      where: {
        id: customerId,
        usersId: req.user.establishment,
      },
    });

    if (!customer) {
      return res.status(404).json({
        message: "Cliente não encontrado",
      });
    }

    // Busca todos os agendamentos do cliente
    const appointments = await Appointment.findAll({
      where: { customerId },
      include: [
        {
          model: Services,
          attributes: ["name", "price"],
        },
      ],
      order: [["date", "DESC"]],
    });

    // Busca todas as compras do cliente
    const sales = await Sales.findAll({
      where: { custumerId: customerId },
      order: [["createdAt", "DESC"]],
    });

    // Para cada venda, busca os produtos relacionados
    const salesWithProducts = await Promise.all(
      sales.map(async (sale) => {
        const saleData = sale.toJSON();

        // Busca os itens desta venda
        const saleItems = await SaleItem.findAll({
          where: { saleId: sale.id },
        });

        // Busca os detalhes dos produtos
        const productsDetails = await Promise.all(
          saleItems.map(async (item) => {
            const product = await Product.findOne({
              where: { id: item.productId },
              attributes: ["id", "name"],
            });
            return {
              id: item.productId,
              name: product ? product.name : "Produto não encontrado",
              quantity: item.quantity,
            };
          })
        );

        return {
          ...saleData,
          products: productsDetails,
        };
      })
    );

    // Busca todos os pets do cliente
    const pets = await Pets.findAll({
      where: { custumerId: customerId },
      order: [["name", "ASC"]],
    });

    return res.status(200).json({
      message: "Dados do cliente encontrados com sucesso",
      data: {
        customer,
        appointments,
        sales: salesWithProducts,
        pets,
      },
    });
  } catch (error) {
    console.error("Erro ao buscar dados do cliente:", error);
    return res.status(500).json({
      message: "Erro ao buscar dados do cliente",
      error: error.message,
    });
  }
});
// Rota para buscar agendamentos do cliente por CPF e data de nascimento
// Rota para buscar agendamentos do cliente por telefone (versão simplificada - SOMENTE NOMES)
router.get("/client-appointments", auth, async (req, res) => {
  try {
    console.log(req.query);
    const { phone } = req.query;

    if (!phone) {
      return res.status(400).json({
        message: "Telefone é obrigatório",
      });
    }

    // Busca o cliente pelo telefone
    const customer = await Custumers.findOne({
      where: {
        phone,
        usersId: req.user.establishment,
      },
    });

    if (!customer) {
      return res.status(404).json({
        message: "Cliente não encontrado para este telefone",
      });
    }

    // Busca os agendamentos do cliente (SEM INCLUDES para evitar problemas de alias)
    const appointments = await Appointment.findAll({
      where: { customerId: customer.id },
      order: [["date", "DESC"]],
    });

    const appointmentsWithNames = await Promise.all(
      appointments.map(async (appointment) => {
        // Busca os nomes do Pet
        const pet = await Pets.findByPk(appointment.petId, {
          attributes: ["name"], // Busca apenas o nome do pet
        });

        // Busca o nome do Cliente (já temos o customer, podemos usar)
        const customerName = customer.name;

        // Busca o nome do Serviço Principal
        const service = await Services.findByPk(appointment.serviceId, {
          attributes: ["name"], // Busca apenas o nome do serviço
        });

        // Busca o nome do Serviço Secundário (se existir)
        const secondaryService = appointment.secondaryServiceId
          ? await Services.findByPk(appointment.secondaryServiceId, {
              attributes: ["name"], // Busca apenas o nome do serviço secundário
            })
          : null;

        // Busca o nome do Serviço Terciário (se existir)
        const tertiaryService = appointment.tertiaryServiceId
          ? await Services.findByPk(appointment.tertiaryServiceId, {
              attributes: ["name"], // Busca apenas o nome do serviço terciário
            })
          : null;

        return {
          id: appointment.id,
          date: appointment.date,
          time: appointment.time,
          type: appointment.type,
          status: appointment.status,
          observation: appointment.observation,
          petName: pet?.name || "Pet não encontrado", // Nome do Pet
          customerName: customerName, // Nome do Cliente
          serviceName: service?.name || "Serviço Principal não encontrado", // Nome do Serviço Principal
          secondaryServiceName:
            secondaryService?.name || "Serviço Secundário não adicionado", // Nome do Serviço Secundário
          tertiaryServiceName:
            tertiaryService?.name || "Serviço Terciário não adicionado", // Nome do Serviço Terciário
        };
      })
    );

    return res.status(200).json({
      message: "Agendamentos encontrados com sucesso",
      data: appointmentsWithNames,
    });
  } catch (error) {
    console.error("Erro ao buscar agendamentos:", error);
    return res.status(500).json({
      message: "Erro ao buscar agendamentos",
      error: error.message,
    });
  }
});
// Rota para deletar um cliente
router.delete("/client/:id", auth, async (req, res) => {
  try {
    const { id } = req.params;

    // Verifica se o cliente existe
    const customer = await Custumers.findOne({
      where: {
        id,
        usersId: req.user.establishment,
      },
    });

    if (!customer) {
      return res.status(404).json({
        message: "Cliente não encontrado",
      });
    }

    const deletedName = customer.name;
    const deletedId = customer.id;

    // Deleta o cliente
    await customer.destroy();

    logActivity({
      req,
      modulo: "clientes",
      acao: "customer_deleted",
      descricao: `Cliente excluído: ${deletedName}`,
      entidadeTipo: "customer",
      entidadeId: deletedId,
    });

    return res.status(200).json({
      message: "Cliente deletado com sucesso",
    });
  } catch (error) {
    console.error("Erro ao deletar cliente:", error);
    return res.status(500).json({
      message: "Erro ao deletar cliente",
      error: error.message,
    });
  }
});

// Rota para importar clientes
router.post("/customers/import", auth, async (req, res) => {
  try {
    const { customers } = req.body;

    if (!customers || !Array.isArray(customers)) {
      return res.status(400).json({
        success: false,
        message: "Dados inválidos para importação",
      });
    }

    // Validar dados básicos de cada cliente
    const validCustomers = customers
      .filter((customer) => {
        return (
          customer.name &&
          customer.name.trim() !== "" &&
          customer.phone &&
          customer.phone.trim() !== ""
        );
      })
      .map((customer) => {
        // Trata a data de nascimento
        let birthDate = null;
        if (customer.birthDate) {
          if (
            customer.birthDate === "0000-00-00" ||
            customer.birthDate === "Invalid date"
          ) {
            birthDate = null;
          } else {
            try {
              // Tenta converter para o formato YYYY-MM-DD
              const date = new Date(customer.birthDate);
              if (!isNaN(date.getTime())) {
                birthDate = date.toISOString().split("T")[0];
              }
            } catch (error) {
              console.error("Erro ao converter data:", error);
              birthDate = null;
            }
          }
        }

        return {
          ...customer,
          usersId: req.user.establishment,
          status: true,
          birthDate: birthDate, // Será null se inválida
        };
      });

    if (validCustomers.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Nenhum cliente válido para importação",
      });
    }

    // Importar clientes com tratamento de erro individual
    const results = await Promise.allSettled(
      validCustomers.map((customer) =>
        Custumers.create(customer).catch((error) => {
          console.error("Erro ao criar cliente:", error);
          return null;
        })
      )
    );

    // Contar sucessos e falhas
    const imported = results.filter(
      (r) => r.status === "fulfilled" && r.value
    ).length;
    const failed = validCustomers.length - imported;

    return res.status(200).json({
      success: true,
      message: `${imported} clientes importados com sucesso${
        failed > 0 ? `. ${failed} falharam.` : ""
      }`,
      importedCount: imported,
      failedCount: failed,
    });
  } catch (error) {
    console.error("Erro ao importar clientes:", error);
    return res.status(500).json({
      success: false,
      message: "Erro ao importar clientes",
      error: error.message,
    });
  }
});

export default router;
