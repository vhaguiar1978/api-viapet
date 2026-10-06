import Appointment from "../models/Appointment.js";
import AppointmentItem from "../models/AppointmentItem.js";
import AppointmentPayment from "../models/AppointmentPayment.js";
import AppointmentStatusHistory from "../models/AppointmentStatusHistory.js";
import Custumers from "../models/Custumers.js";
import Finance from "../models/Finance.js";
import PaymentMethodFee, {
  DEFAULT_PAYMENT_METHODS,
  normalizePaymentMethodKey,
  computeBreakdown,
} from "../models/PaymentMethodFee.js";
import Products from "../models/Products.js";
import Services from "../models/Services.js";
import Receivable from "../models/Receivable.js";
import { Op, QueryTypes } from "sequelize";
import sequelize from "../database/config.js";
import { calculateChargeTruth } from "./financialTruth.js";

const toNumber = (value) => Number.parseFloat(value || 0) || 0;

const normalizeStatus = (status) => (status || "").toLowerCase();
const isComandaManagedFinanceReference = (reference) =>
  /^appointment_(payment:|balance:|free:)/.test(String(reference || ""));
const toTimestamp = (value) => {
  if (!value) return 0;
  const normalizedValue =
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? `${value}T12:00:00`
      : value;
  const parsed = new Date(normalizedValue).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
};
const getLatestAppointmentPaymentFinanceId = (payments = []) =>
  payments
    .filter((payment) => payment?.financeId)
    .reduce((latestPayment, currentPayment) => {
      if (!latestPayment) {
        return currentPayment;
      }

      const latestTimestamp = Math.max(
        toTimestamp(latestPayment.updatedAt),
        toTimestamp(latestPayment.paidAt),
        toTimestamp(latestPayment.createdAt),
        toTimestamp(latestPayment.dueDate),
      );
      const currentTimestamp = Math.max(
        toTimestamp(currentPayment.updatedAt),
        toTimestamp(currentPayment.paidAt),
        toTimestamp(currentPayment.createdAt),
        toTimestamp(currentPayment.dueDate),
      );

      return currentTimestamp >= latestTimestamp ? currentPayment : latestPayment;
    }, null)?.financeId || null;

export const dedupeSharedPackagePayments = (payments = []) => {
  const normalizedPayments = Array.isArray(payments) ? payments : [];
  const seen = new Set();

  return normalizedPayments.filter((payment) => {
    const financeId = String(payment?.financeId || "").trim();
    const fingerprint = financeId
      ? `finance:${financeId}`
      : [
          String(payment?.paidAt || payment?.dueDate || payment?.date || "").slice(0, 19),
          String(payment?.paymentMethod || "").trim().toLowerCase(),
          Number(payment?.grossAmount ?? payment?.amount ?? 0).toFixed(2),
          Number(payment?.netAmount ?? payment?.amount ?? 0).toFixed(2),
          String(payment?.details || "").trim().toLowerCase(),
          String(payment?.status || "").trim().toLowerCase(),
        ].join("|");

    if (seen.has(fingerprint)) {
      return false;
    }

    seen.add(fingerprint);
    return true;
  });
};

export const calculateAppointmentOutstandingSummary = async (appointment) => {
  if (!appointment?.id || !appointment?.usersId) {
    throw new Error("Agendamento inválido para cálculo financeiro");
  }

  const packageGroupId = String(appointment.packageGroupId || "").trim();
  let chargeAppointment = appointment;
  let relevantAppointmentIds = [appointment.id];

  if (packageGroupId) {
    const occurrences = await Appointment.findAll({
      where: { usersId: appointment.usersId, packageGroupId },
      attributes: ["id", "usersId", "customerId", "petId", "serviceId", "secondaryServiceId", "tertiaryServiceId", "date", "time", "package", "packageNumber", "packageMax", "packageGroupId"],
      order: [["packageNumber", "ASC"], ["date", "ASC"], ["time", "ASC"], ["createdAt", "ASC"]],
    });
    if (occurrences.length) {
      chargeAppointment = occurrences.find((row) => Number(row.packageNumber || 0) === 1) || occurrences[0];
      relevantAppointmentIds = occurrences.map((row) => row.id);
    }
  }

  const [items, payments] = await Promise.all([
    AppointmentItem.findAll({
      where: { usersId: appointment.usersId, appointmentId: chargeAppointment.id },
      order: [["createdAt", "ASC"]],
    }),
    AppointmentPayment.findAll({
      where: { usersId: appointment.usersId, appointmentId: { [Op.in]: relevantAppointmentIds } },
      order: [["dueDate", "ASC"], ["createdAt", "ASC"]],
    }),
  ]);

  const effectivePayments = packageGroupId ? dedupeSharedPackagePayments(payments) : payments;
  return {
    summary: await calculateAppointmentSummary(chargeAppointment, items, effectivePayments),
    chargeAppointment,
    relevantAppointmentIds,
    payments: effectivePayments,
  };
};

export const calculateMachineFeeBreakdown = (grossAmount, feePercentage = 0) => {
  const gross = toNumber(grossAmount);
  const percent = toNumber(feePercentage);
  const feeAmount = Number(((gross * percent) / 100).toFixed(2));
  const netAmount = Number((gross - feeAmount).toFixed(2));

  return {
    grossAmount: gross,
    feePercentage: percent,
    feeAmount,
    netAmount,
  };
};

const _methodFeeCache = new Map();
const _METHOD_FEE_CACHE_TTL_MS = 60_000;
const _appointmentFinanceSyncLocks = new Map();

async function loadUserMethodFees(usersId) {
  const cached = _methodFeeCache.get(usersId);
  if (cached && Date.now() - cached.at < _METHOD_FEE_CACHE_TTL_MS) {
    return cached.data;
  }

  let rows = await PaymentMethodFee.findAll({ where: { usersId } });
  if (rows.length === 0) {
    rows = await PaymentMethodFee.bulkCreate(
      DEFAULT_PAYMENT_METHODS.map((d) => ({ ...d, usersId })),
      { returning: true },
    );
  }

  const byKey = rows.reduce((acc, row) => {
    acc[row.method] = {
      label: row.label,
      feePercent: Number(row.feePercent || 0),
      feeFixed: Number(row.feeFixed || 0),
      active: Boolean(row.active),
    };
    return acc;
  }, {});

  _methodFeeCache.set(usersId, { at: Date.now(), data: byKey });
  return byKey;
}

export function invalidateMethodFeeCache(usersId) {
  if (usersId) _methodFeeCache.delete(usersId);
  else _methodFeeCache.clear();
}

export async function resolveFeeBreakdownForMethod({
  usersId,
  grossAmount,
  paymentMethod,
  hasInstallments = false,
  overridePercent,
  overrideFixed,
}) {
  const key = normalizePaymentMethodKey(paymentMethod, { hasInstallments });
  const map = await loadUserMethodFees(usersId);
  const cfg = map[key];

  const pct = overridePercent != null ? Number(overridePercent) : cfg?.feePercent ?? 0;
  const fixed = overrideFixed != null ? Number(overrideFixed) : cfg?.feeFixed ?? 0;

  const breakdown = computeBreakdown(grossAmount, pct, fixed);
  return {
    methodKey: key,
    methodLabel: cfg?.label || key,
    ...breakdown,
  };
}

export const logAppointmentEvent = async ({
  appointmentId,
  usersId,
  createdBy,
  status,
  notes,
  eventType = "status_change",
}) => {
  return AppointmentStatusHistory.create({
    appointmentId,
    usersId,
    createdBy,
    status,
    notes,
    eventType,
  });
};

const getLegacyServiceItems = async (appointment) => {
  const serviceIds = [
    appointment.serviceId,
    appointment.secondaryServiceId,
    appointment.tertiaryServiceId,
  ].filter(Boolean);

  if (serviceIds.length === 0) {
    return [];
  }

  const services = await Services.findAll({
    where: {
      id: serviceIds,
    },
  });

  const serviceMap = new Map(services.map((service) => [service.id, service]));

  return serviceIds
    .map((serviceId, index) => {
      const service = serviceMap.get(serviceId);
      if (!service) return null;

      return {
        id: `legacy-${service.id}-${index}`,
        appointmentId: appointment.id,
        usersId: appointment.usersId,
        type: "service",
        serviceId: service.id,
        productId: null,
        description: service.name,
        quantity: 1,
        unitPrice: toNumber(service.price),
        discount: 0,
        total: toNumber(service.price),
        observation: null,
        legacy: true,
      };
    })
    .filter(Boolean);
};

const buildLegacyServiceItemsFromServiceMap = (appointment, serviceMap = new Map()) => {
  const serviceIds = [
    appointment?.serviceId,
    appointment?.secondaryServiceId,
    appointment?.tertiaryServiceId,
  ].filter(Boolean);

  if (serviceIds.length === 0) {
    return [];
  }

  return serviceIds
    .map((serviceId, index) => {
      const service = serviceMap.get(String(serviceId));
      if (!service) return null;

      return {
        id: `legacy-${service.id}-${index}`,
        appointmentId: appointment.id,
        usersId: appointment.usersId,
        type: "service",
        serviceId: service.id,
        productId: null,
        description: service.name,
        quantity: 1,
        unitPrice: toNumber(service.price),
        discount: 0,
        total: toNumber(service.price),
        observation: null,
        legacy: true,
        Service: service,
        Product: null,
      };
    })
    .filter(Boolean);
};

export const hydrateAppointmentsWithFinancialDetails = async (
  appointments = [],
  usersId,
  options = {},
) => {
  const includePackageContext = Boolean(options?.includePackageContext);
  const normalizedAppointments = (Array.isArray(appointments) ? appointments : [])
    .map((appointment) =>
      typeof appointment?.toJSON === "function" ? appointment.toJSON() : appointment,
    )
    .filter(Boolean);

  if (!normalizedAppointments.length || !usersId) {
    return normalizedAppointments;
  }

  const appointmentIds = normalizedAppointments
    .map((appointment) => appointment?.id)
    .filter(Boolean);

  if (!appointmentIds.length) {
    return normalizedAppointments;
  }

  const packageGroupIds = includePackageContext
    ? [
        ...new Set(
            normalizedAppointments
              .map((appointment) => String(appointment?.packageGroupId || "").trim())
              .filter(Boolean),
          ),
      ]
    : [];

  let packageOccurrences = [];
  if (packageGroupIds.length) {
    try {
      packageOccurrences = await Appointment.findAll({
        where: {
          usersId,
          packageGroupId: {
            [Op.in]: packageGroupIds,
          },
        },
        attributes: [
          "id",
          "date",
          "time",
          "packageNumber",
          "packageMax",
          "packageGroupId",
          "status",
          "responsibleId",
          "sellerName",
        ],
        order: [
          ["packageNumber", "ASC"],
          ["date", "ASC"],
          ["time", "ASC"],
        ],
      });
    } catch (error) {
      console.error("[hydrateAppointments] packageOccurrences falhou:", error?.message || error);
      packageOccurrences = [];
    }
  }

  const packageOccurrenceIds = packageOccurrences
    .map((appointment) => appointment?.id)
    .filter(Boolean);
  const allRelevantAppointmentIds = [
    ...new Set([...appointmentIds, ...packageOccurrenceIds]),
  ];

  const safeFindAll = async (label, runner) => {
    try {
      return await runner();
    } catch (error) {
      console.error(`[hydrateAppointments] ${label} falhou:`, error?.message || error);
      return [];
    }
  };

  const [items, payments, history] = await Promise.all([
    safeFindAll("AppointmentItem", () =>
      AppointmentItem.findAll({
        where: {
          appointmentId: allRelevantAppointmentIds,
          usersId,
        },
        order: [["createdAt", "ASC"]],
      }),
    ),
    safeFindAll("AppointmentPayment", () =>
      AppointmentPayment.findAll({
        where: {
          appointmentId: allRelevantAppointmentIds,
          usersId,
        },
        order: [["dueDate", "ASC"], ["createdAt", "ASC"]],
      }),
    ),
    safeFindAll("AppointmentStatusHistory", () =>
      AppointmentStatusHistory.findAll({
        where: {
          appointmentId: allRelevantAppointmentIds,
          usersId,
        },
        order: [["createdAt", "DESC"]],
      }),
    ),
  ]);

  const serviceIds = [
    ...new Set(
      [
        ...normalizedAppointments.flatMap((appointment) => [
          appointment?.serviceId,
          appointment?.secondaryServiceId,
          appointment?.tertiaryServiceId,
          appointment?.Service?.id,
        ]),
        ...items.map((item) => item?.serviceId),
      ]
        .map((value) => String(value || "").trim())
        .filter(Boolean),
    ),
  ];
  const productIds = [
    ...new Set(
      items
        .map((item) => String(item?.productId || "").trim())
        .filter(Boolean),
    ),
  ];

  const [services, products] = await Promise.all([
    serviceIds.length
      ? Services.findAll({
          where: {
            id: serviceIds,
          },
        })
      : [],
    productIds.length
      ? Products.findAll({
          where: {
            id: productIds,
            usersId,
          },
        })
      : [],
  ]);

  const serviceMap = new Map(
    services.map((service) => [
      String(service.id),
      typeof service?.toJSON === "function" ? service.toJSON() : service,
    ]),
  );
  const productMap = new Map(
    products.map((product) => [
      String(product.id),
      typeof product?.toJSON === "function" ? product.toJSON() : product,
    ]),
  );

  const itemsByAppointmentId = items.reduce((acc, item) => {
    const key = String(item.appointmentId || "");
    if (!key) return acc;
    if (!acc[key]) acc[key] = [];
    const normalizedItem =
      typeof item?.toJSON === "function" ? item.toJSON() : item;
    acc[key].push({
      ...normalizedItem,
      Service: normalizedItem.serviceId
        ? serviceMap.get(String(normalizedItem.serviceId)) || null
        : null,
      Product: normalizedItem.productId
        ? productMap.get(String(normalizedItem.productId)) || null
        : null,
    });
    return acc;
  }, {});
  const paymentsByAppointmentId = payments.reduce((acc, payment) => {
    const key = String(payment.appointmentId || "");
    if (!key) return acc;
    if (!acc[key]) acc[key] = [];
    acc[key].push(typeof payment?.toJSON === "function" ? payment.toJSON() : payment);
    return acc;
  }, {});
  const historyByAppointmentId = history.reduce((acc, entry) => {
    const key = String(entry.appointmentId || "");
    if (!key) return acc;
    if (!acc[key]) acc[key] = [];
    acc[key].push(typeof entry?.toJSON === "function" ? entry.toJSON() : entry);
    return acc;
  }, {});
  const packageOccurrencesByGroupId = packageOccurrences.reduce((acc, appointment) => {
    const packageGroupId = String(appointment?.packageGroupId || "").trim();
    if (!packageGroupId) return acc;
    if (!acc[packageGroupId]) acc[packageGroupId] = [];
    acc[packageGroupId].push(
      typeof appointment?.toJSON === "function" ? appointment.toJSON() : appointment,
    );
    return acc;
  }, {});
  const sharedPackagePaymentsByGroupId = Object.entries(packageOccurrencesByGroupId).reduce(
    (acc, [packageGroupId, occurrences]) => {
      const paidPayments = dedupeSharedPackagePayments(
        occurrences.flatMap((occurrence) =>
          (paymentsByAppointmentId[String(occurrence?.id || "")] || []).filter(
            (payment) => normalizeStatus(payment.status) === "pago",
          ),
        ),
      );
      acc[packageGroupId] = paidPayments;
      return acc;
    },
    {},
  );

  return Promise.all(
    normalizedAppointments.map(async (appointment) => {
      const appointmentId = String(appointment.id || "");
      const itemsList = itemsByAppointmentId[appointmentId] || [];
      const paymentsList = paymentsByAppointmentId[appointmentId] || [];
      const statusHistory = historyByAppointmentId[appointmentId] || [];
      const legacyItemsList = itemsList.length
        ? []
        : buildLegacyServiceItemsFromServiceMap(appointment, serviceMap);
      const summary = await calculateAppointmentSummary(
        appointment,
        itemsList.length ? itemsList : legacyItemsList,
        paymentsList,
      );

      return {
        ...appointment,
        Service: appointment?.serviceId
          ? serviceMap.get(String(appointment.serviceId)) ||
            appointment?.Service ||
            null
          : appointment?.Service || null,
        itemsList,
        legacyItemsList,
        paymentsList,
        statusHistory,
        packageOccurrences: appointment?.packageGroupId
          ? packageOccurrencesByGroupId[String(appointment.packageGroupId).trim()] || []
          : appointment?.packageOccurrences || [],
        sharedPackagePayments: appointment?.packageGroupId
          ? sharedPackagePaymentsByGroupId[String(appointment.packageGroupId).trim()] || []
          : appointment?.sharedPackagePayments || [],
        summary: {
          ...summary,
          usesLegacyItems: !itemsList.length && legacyItemsList.length > 0,
        },
      };
    }),
  );
};

export const calculateAppointmentSummary = async (appointment, items, payments) => {
  const effectiveItems =
    items.length > 0 ? items : await getLegacyServiceItems(appointment);

  const itemCount = effectiveItems.length;
  const servicesCount = effectiveItems.filter((item) => item.type === "service").length;
  const productsCount = effectiveItems.filter((item) => item.type === "product").length;
  const subtotal = effectiveItems.reduce(
    (sum, item) => sum + toNumber(item.unitPrice) * Number(item.quantity || 0),
    0,
  );
  const discountTotal = effectiveItems.reduce(
    (sum, item) => sum + toNumber(item.discount),
    0,
  );
  const total = effectiveItems.reduce((sum, item) => sum + toNumber(item.total), 0);
  const paid = payments
    .filter((payment) => normalizeStatus(payment.status) === "pago")
    .reduce(
      (sum, payment) => sum + toNumber(payment.grossAmount || payment.amount),
      0,
    );
  const paidNet = payments
    .filter((payment) => normalizeStatus(payment.status) === "pago")
    .reduce(
      (sum, payment) =>
        sum + toNumber(payment.netAmount || payment.grossAmount || payment.amount),
      0,
    );
  const pendingPayments = payments
    .filter((payment) => normalizeStatus(payment.status) === "pendente")
    .reduce(
      (sum, payment) => sum + toNumber(payment.grossAmount || payment.amount),
      0,
    );
  const pendingNet = payments
    .filter((payment) => normalizeStatus(payment.status) === "pendente")
    .reduce(
      (sum, payment) =>
        sum + toNumber(payment.netAmount || payment.grossAmount || payment.amount),
      0,
    );
  const chargeTruth = calculateChargeTruth({ total, payments });
  const balance = chargeTruth.openAmount;
  const financialStatus = chargeTruth.status;

  return {
    itemCount,
    servicesCount,
    productsCount,
    subtotal,
    discountTotal,
    total,
    paid,
    paidNet,
    pendingPayments,
    pendingNet,
    balance,
    financialStatus,
    usesLegacyItems: items.length === 0 && effectiveItems.length > 0,
  };
};

const syncAppointmentFinanceUnlocked = async (appointmentId) => {
  const appointment = await Appointment.findByPk(appointmentId);
  if (!appointment) {
    throw new Error("Agendamento não encontrado");
  }

  const isPackageAppointment =
    Boolean(String(appointment.packageGroupId || "").trim()) ||
    (Boolean(appointment.package) && Number(appointment.packageMax || 0) > 1);
  const packageNumber = Number(appointment.packageNumber || 0) || 0;
  let isPrimaryPackageOccurrence = !isPackageAppointment || packageNumber === 1;
  if (isPackageAppointment && packageNumber <= 0 && appointment.packageGroupId) {
    const firstPackageOccurrence = await Appointment.findOne({
      where: {
        usersId: appointment.usersId,
        packageGroupId: appointment.packageGroupId,
      },
      attributes: ["id"],
      order: [["date", "ASC"], ["time", "ASC"], ["createdAt", "ASC"]],
    });
    isPrimaryPackageOccurrence = String(firstPackageOccurrence?.id || "") === String(appointment.id);
  }

  const currentLinkedFinance = appointment.financeId
    ? await Finance.findOne({
        where: { id: appointment.financeId, usersId: appointment.usersId },
      })
    : null;

  const [items, loadedPayments, customer] = await Promise.all([
    AppointmentItem.findAll({
      where: { appointmentId, usersId: appointment.usersId },
      order: [["createdAt", "ASC"]],
    }),
    AppointmentPayment.findAll({
      where: { appointmentId, usersId: appointment.usersId },
      order: [["dueDate", "ASC"], ["createdAt", "ASC"]],
    }),
    Custumers.findOne({
      where: { id: appointment.customerId, usersId: appointment.usersId },
    }),
  ]);
  const payments = loadedPayments;

  const packageFinancialContext = isPackageAppointment && appointment.packageGroupId
    ? await calculateAppointmentOutstandingSummary(appointment)
    : null;
  const summary = packageFinancialContext?.summary || await calculateAppointmentSummary(appointment, items, payments);
  const confirmedPayments = (packageFinancialContext?.payments || payments)
    .filter((payment) => normalizeStatus(payment.status) === "pago")
    .sort((a, b) => toTimestamp(b.paidAt || b.updatedAt) - toTimestamp(a.paidAt || a.updatedAt));
  const latestConfirmedPayment = confirmedPayments[0] || null;
  const projectionStatus = {
    pago: "paid",
    parcial: "partial",
    pendente: "pending",
    sem_cobranca: "no_charge",
  }[summary.financialStatus] || "pending";

  // `appointment_payments` + itens são a fonte; Appointment e Receivable são
  // projeções para agenda/CRM/IA e nunca decidem se há dívida.
  await appointment.update({
    paymentStatus: projectionStatus,
    paymentAmount: summary.paid,
    paidAt: projectionStatus === "paid" ? latestConfirmedPayment?.paidAt || new Date() : null,
    paymentMethod: latestConfirmedPayment?.paymentMethod || appointment.paymentMethod || null,
  });
  const receivableWhere = appointment.receivableId
    ? { id: appointment.receivableId, usersId: appointment.usersId }
    : { appointmentId: appointment.id, usersId: appointment.usersId };
  await Receivable.update(
    {
      status: projectionStatus === "paid" ? "paid" : projectionStatus === "partial" ? "partial" : "open",
      paidAt: projectionStatus === "paid" ? latestConfirmedPayment?.paidAt || new Date() : null,
      paymentMethod: latestConfirmedPayment?.paymentMethod || null,
    },
    { where: receivableWhere },
  );
  const customerName = customer?.name || "Cliente não identificado";
  const appointmentDate = appointment.date
    ? new Date(`${appointment.date}T12:00:00`)
    : new Date();

  for (const payment of payments) {
    const financePayload = {
      type: "entrada",
      description: `Agendamento - ${customerName}`,
      amount: toNumber(payment.netAmount || payment.grossAmount || payment.amount),
      grossAmount: toNumber(payment.grossAmount || payment.amount),
      feePercentage: toNumber(payment.feePercentage),
      feeAmount: toNumber(payment.feeAmount),
      netAmount: toNumber(payment.netAmount || payment.grossAmount || payment.amount),
      date:
        normalizeStatus(payment.status) === "pago"
          ? payment.paidAt || new Date()
          : appointmentDate,
      dueDate: payment.dueDate ? new Date(`${payment.dueDate}T12:00:00`) : appointmentDate,
      category: "Agendamentos",
      subCategory: appointment.type || "Agenda",
      expenseType: "variavel",
      frequency: "unico",
      paymentMethod: payment.paymentMethod || "Pendente",
      status: normalizeStatus(payment.status) || "pendente",
      reference: `appointment_payment:${payment.id}`,
      notes: payment.details,
      createdBy: payment.createdBy,
      usersId: appointment.usersId,
    };

    let financeRecord = payment.financeId
      ? await Finance.findOne({
          where: { id: payment.financeId, usersId: appointment.usersId },
        })
      : await Finance.findOne({
          where: {
            reference: `appointment_payment:${payment.id}`,
            usersId: appointment.usersId,
          },
        });

    if (financeRecord) {
      await financeRecord.update(financePayload);
    } else {
      financeRecord = await Finance.create(financePayload);
      await payment.update({ financeId: financeRecord.id });
    }
  }

  const canceledPayments = payments.filter(
    (payment) => normalizeStatus(payment.status) === "cancelado" && payment.financeId,
  );

  for (const payment of canceledPayments) {
    const financeRecord = await Finance.findOne({
      where: { id: payment.financeId, usersId: appointment.usersId },
    });
    if (financeRecord) {
      await financeRecord.update({
        status: "cancelado",
        amount: 0,
        grossAmount: 0,
        feeAmount: 0,
        netAmount: 0,
      });
    }
  }

  if (
    currentLinkedFinance &&
    !isComandaManagedFinanceReference(currentLinkedFinance.reference) &&
    (items.length > 0 || payments.length > 0)
  ) {
    await currentLinkedFinance.destroy();
    await appointment.update({ financeId: null });
  }

  const balanceReference = `appointment_balance:${appointment.id}`;
  const existingBalanceFinances = await Finance.findAll({
    where: {
      reference: balanceReference,
      usersId: appointment.usersId,
    },
    order: [["updatedAt", "DESC"], ["id", "DESC"]],
  });
  const existingBalanceFinance =
    existingBalanceFinances.find(
      (finance) => Number(finance.id) === Number(appointment.financeId),
    ) ||
    existingBalanceFinances[0] ||
    null;
  const duplicateBalanceFinanceIds = existingBalanceFinances
    .filter((finance) => Number(finance.id) !== Number(existingBalanceFinance?.id))
    .map((finance) => finance.id);

  if (duplicateBalanceFinanceIds.length) {
    await Finance.destroy({
      where: {
        id: { [Op.in]: duplicateBalanceFinanceIds },
        usersId: appointment.usersId,
      },
    });
  }

  // A comanda de um pacotinho representa o valor total do grupo e o frontend
  // contabiliza financeiramente apenas a primeira ocorrencia. Criar um saldo
  // em cada data seguinte fazia um pacote pago reaparecer como divida varias
  // vezes. Ocorrencias secundarias podem exibir o pagamento compartilhado,
  // mas nunca geram outro appointment_balance.
  if (isPackageAppointment && !isPrimaryPackageOccurrence) {
    if (existingBalanceFinance) {
      await existingBalanceFinance.destroy();
    }
    const freeAppointmentFinance = await Finance.findOne({
      where: {
        reference: `appointment_free:${appointment.id}`,
        usersId: appointment.usersId,
      },
    });
    if (freeAppointmentFinance) {
      await freeAppointmentFinance.destroy();
    }
    const latestPaymentFinanceId = getLatestAppointmentPaymentFinanceId(payments);
    await appointment.update({ financeId: latestPaymentFinanceId || null });
    const primaryAppointmentId = packageFinancialContext?.chargeAppointment?.id;
    if (primaryAppointmentId && String(primaryAppointmentId) !== String(appointment.id)) {
      await syncAppointmentFinance(primaryAppointmentId);
    }
    return summary;
  }

  if (summary.balance > 0) {
    const earliestPendingDate =
      payments.find((payment) => normalizeStatus(payment.status) === "pendente")?.dueDate ||
      appointment.date;
    const hasPendingPaymentRows = payments.some(
      (payment) => normalizeStatus(payment.status) === "pendente",
    );
    const hasAnyPaymentRows = payments.length > 0;

    // Pacotinhos podem ter pagamento menor que o preço cheio do serviço.
    // Quando já existe payment row, esse payment é a fonte da cobrança e não
    // devemos gerar um balance extra para a sessão.
    if (hasPendingPaymentRows || (isPackageAppointment && hasAnyPaymentRows)) {
      if (existingBalanceFinance) {
        await existingBalanceFinance.destroy();
      }

      const latestPaymentFinanceId = getLatestAppointmentPaymentFinanceId(payments);
      await appointment.update({ financeId: latestPaymentFinanceId });
      return summary;
    }

    const balancePayload = {
      type: "entrada",
      description: `Saldo agendamento - ${customerName}`,
      amount: summary.balance,
      grossAmount: summary.balance,
      feePercentage: 0,
      feeAmount: 0,
      netAmount: summary.balance,
      date: appointmentDate,
      dueDate: earliestPendingDate
        ? new Date(`${earliestPendingDate}T12:00:00`)
        : appointmentDate,
      category: "Agendamentos",
      subCategory: appointment.type || "Agenda",
      expenseType: "variavel",
      frequency: "unico",
      paymentMethod: "Pendente",
      status: "pendente",
      reference: balanceReference,
      notes: "Saldo em aberto da comanda do agendamento",
      createdBy: appointment.responsibleId || appointment.usersId,
      usersId: appointment.usersId,
    };

    if (existingBalanceFinance) {
      await existingBalanceFinance.update(balancePayload);
      await appointment.update({ financeId: existingBalanceFinance.id });
    } else {
      const newBalanceFinance = await Finance.create(balancePayload);
      await appointment.update({ financeId: newBalanceFinance.id });
    }
  } else {
    if (existingBalanceFinance) {
      await existingBalanceFinance.destroy();
    }

    const latestPaymentFinanceId = getLatestAppointmentPaymentFinanceId(payments);
    if (latestPaymentFinanceId) {
      await appointment.update({ financeId: latestPaymentFinanceId });
    } else {
      const freeAppointmentFinance = await Finance.findOne({
        where: {
          reference: `appointment_free:${appointment.id}`,
          usersId: appointment.usersId,
        },
      });
      if (freeAppointmentFinance) {
        await freeAppointmentFinance.destroy();
      }

      if (appointment.financeId) {
        const linkedFinance = await Finance.findOne({
          where: { id: appointment.financeId, usersId: appointment.usersId },
        });
        if (linkedFinance) {
          await linkedFinance.destroy();
        }
      }
      await appointment.update({ financeId: null });
    }
  }

  return summary;
};

export const syncAppointmentFinance = async (appointmentId) => {
  const lockKey = String(appointmentId || "");
  const previousSync = _appointmentFinanceSyncLocks.get(lockKey) || Promise.resolve();
  const currentSync = previousSync
    .catch(() => null)
    .then(async () => {
      if (sequelize.getDialect() !== "postgres") {
        return syncAppointmentFinanceUnlocked(appointmentId);
      }

      // O transaction-scoped advisory lock serializa esta projeção também entre
      // processos/instâncias. A transação mantém a mesma conexão até o fim do
      // cálculo, mesmo que as queries da projeção usem o pool normalmente.
      const lockName = `appointment-finance:${lockKey}`;
      return sequelize.transaction(async (transaction) => {
        await sequelize.query("SELECT pg_advisory_xact_lock(hashtextextended(:lockName, 0))", {
          replacements: { lockName },
          type: QueryTypes.SELECT,
          transaction,
        });
        return await syncAppointmentFinanceUnlocked(appointmentId);
      });
    });

  _appointmentFinanceSyncLocks.set(lockKey, currentSync);

  try {
    return await currentSync;
  } finally {
    if (_appointmentFinanceSyncLocks.get(lockKey) === currentSync) {
      _appointmentFinanceSyncLocks.delete(lockKey);
    }
  }
};

// Status que indicam que o pet ja foi entregue/atendido — quando um agendamento
// chega a um destes, presume-se que a parcela com forma de pagamento registrada
// foi efetivamente recebida.
export const DELIVERED_APPOINTMENT_STATUSES = ["entregue", "concluido", "atendido", "pronto"];

// Confirma automaticamente como "pago" as parcelas pendentes de agendamentos ja
// entregues que tenham forma de pagamento e valor registrados, e ressincroniza o
// Finance. E a MESMA regra do antigo botao "Recalcular pagamentos", agora
// reutilizavel: pode rodar para UM agendamento (ao marcar como entregue) ou para
// TODOS (varredura completa, quando appointmentId nao e informado).
//
// REGRA DE SEGURANCA: parcela SEM forma de pagamento nunca e confirmada — essas
// continuam pendentes (fiado / divida real). So confirma o que tem indicio claro
// de pagamento, evitando a "divida fantasma" no card da agenda.
export const repairDeliveredAppointmentPayments = async (usersId, { appointmentId } = {}) => {
  const paymentWhere = { usersId, status: "pendente" };
  if (appointmentId) {
    paymentWhere.appointmentId = String(appointmentId);
  }

  const candidatePayments = await AppointmentPayment.findAll({ where: paymentWhere });

  const appointmentIdsToCheck = [
    ...new Set(
      candidatePayments
        .map((payment) => String(payment.appointmentId || ""))
        .filter(Boolean),
    ),
  ];

  const appointmentsById = appointmentIdsToCheck.length
    ? new Map(
        (
          await Appointment.findAll({
            where: { id: appointmentIdsToCheck, usersId },
          })
        ).map((appointment) => [String(appointment.id), appointment]),
      )
    : new Map();

  const affectedAppointmentIds = new Set();
  let repairedCount = 0;

  for (const payment of candidatePayments) {
    const method = String(payment.paymentMethod || "").trim();
    const amount = Number(payment.grossAmount || payment.amount || 0) || 0;
    if (!method || amount <= 0) continue;

    const appointment = appointmentsById.get(String(payment.appointmentId));
    const appointmentStatus = String(appointment?.status || "").trim().toLowerCase();
    if (!DELIVERED_APPOINTMENT_STATUSES.includes(appointmentStatus)) continue;

    await payment.update({
      status: "pago",
      paidAt: payment.paidAt || payment.updatedAt || payment.createdAt || new Date(),
    });
    repairedCount += 1;
    affectedAppointmentIds.add(String(payment.appointmentId));
  }

  for (const affectedId of affectedAppointmentIds) {
    try {
      await syncAppointmentFinance(affectedId);
    } catch (syncError) {
      console.error("Erro ao ressincronizar agendamento:", affectedId, syncError);
    }
  }

  return { repairedCount, affectedAppointmentIds };
};

export const getAppointmentComandaDetails = async (appointmentId, usersId) => {
  const appointment = await Appointment.findOne({
    where: {
      id: appointmentId,
      usersId,
    },
  });

  if (!appointment) {
    return null;
  }

  const [items, payments, history, products, services] = await Promise.all([
    AppointmentItem.findAll({
      where: { appointmentId },
      order: [["createdAt", "ASC"]],
    }),
    AppointmentPayment.findAll({
      where: { appointmentId },
      order: [["dueDate", "ASC"], ["createdAt", "ASC"]],
    }),
    AppointmentStatusHistory.findAll({
      where: { appointmentId },
      order: [["createdAt", "DESC"]],
    }),
    Products.findAll({
      attributes: ["id", "name", "price", "stoke"],
      where: { usersId },
    }),
    Services.findAll({
      attributes: ["id", "name", "price", "category"],
      where: { establishment: usersId },
    }),
  ]);

  const summary = await calculateAppointmentSummary(appointment, items, payments);
  if (summary.total <= 0 && payments.length === 0 && appointment.financeId) {
    await syncAppointmentFinance(appointment.id);
    await appointment.reload();
  }
  const legacyItems = items.length === 0 ? await getLegacyServiceItems(appointment) : [];
  const finance = appointment.financeId
    ? await Finance.findByPk(appointment.financeId)
    : null;
  const packageOccurrences =
    appointment.packageGroupId || (appointment.package && Number(appointment.packageMax || 0) > 1)
      ? await Appointment.findAll({
          where: appointment.packageGroupId
            ? {
                usersId,
                packageGroupId: appointment.packageGroupId,
              }
            : {
                usersId,
                customerId: appointment.customerId,
                petId: appointment.petId,
                serviceId: appointment.serviceId,
                package: true,
                packageMax: appointment.packageMax,
              },
          attributes: ["id", "date", "time", "packageNumber", "packageMax", "packageGroupId", "status"],
          order: [
            ["packageNumber", "ASC"],
            ["date", "ASC"],
            ["time", "ASC"],
          ],
        })
      : [];
  const sharedPackagePayments =
    packageOccurrences.length > 0
      ? dedupeSharedPackagePayments(
          await AppointmentPayment.findAll({
            where: {
              appointmentId: packageOccurrences.map((occurrence) => occurrence.id),
              usersId,
            },
            order: [["dueDate", "ASC"], ["createdAt", "ASC"]],
          }),
        )
      : [];

  return {
    appointment,
    items,
    legacyItems,
    payments,
    history,
    summary,
    finance,
    packageOccurrences,
    sharedPackagePayments,
    catalogs: {
      products,
      services,
    },
  };
};
