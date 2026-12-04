import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { UserRole, LiquidationStatus, PeriodStatus, ItemType, LiquidationType, Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';
import { authenticate, requireRole } from '../middleware/auth';
import { assertCompanyAccess } from '../middleware/tenancy';
import { AppError, NotFoundError } from '../middleware/errorHandler';
import { generarLiquidacionMensual, confirmarLiquidacion, valorJornalFalta, calcularPrimaAntiguedad, recalcularTitularDelPeriodo } from '../services/liquidation.service';
import { esMiCasaSA, grupoConsejoDeEmpresa, TIPO_APORTE_CONSTRUCCION } from '../services/construccion.service';
import { applyRate, divRoundHalfUp } from '../utils/money';
import { calcularAguinaldo, calcularAguinaldoBrutoSemestre } from '../services/aguinaldo.service';
import { calcularLiquidacionLicencia, calcularLiquidacionFinal } from '../services/vacation.service';
import { calcularAportesObreros, calcularAportesPatronales, fonasaCargasDeSeguroSalud } from '../services/bps.service';
import { resolverContratoEnMes } from '../services/contract.service';
import { recordAudit } from '../services/audit.service';
import { calcularIrpfMensual, calcularIrpfAguinaldo } from '../services/irpf.service';
import { recalcularIrpfMensual } from '../services/irpfMensual.service';
import { parametersService } from '../services/parameters.service';
import { generateReciboPDF, reciboFilename } from '../services/pdf.service';

export const liquidationRouter = Router();

// Control de acceso a nivel de objeto (evita IDOR entre empresas): una
// liquidación solo es accesible si el usuario tiene membresía activa sobre la
// empresa del período (o es superadmin de plataforma). Se llama en TODOS los
// endpoints que operan sobre una liquidación por :id.
async function assertLiquidationAccess(req: Request, liquidationId: string): Promise<void> {
  const liq = await prisma.liquidation.findUnique({
    where: { id: liquidationId },
    select: { period: { select: { companyId: true } }, employee: { select: { companyId: true } } },
  });
  if (!liq) throw new NotFoundError('Liquidación');
  await assertCompanyAccess(req, liq.period?.companyId ?? liq.employee?.companyId ?? null);
}


// GET /api/liquidation/periods
liquidationRouter.get('/periods', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const companyId = (req.query.companyId as string) || req.user!.companyId;
    if (!companyId) throw new AppError(400, 'companyId requerido');
    await assertCompanyAccess(req, companyId);

    const periods = await prisma.payrollPeriod.findMany({
      where: {
        companyId,
        ...(req.query.year && { year: parseInt(req.query.year as string) }),
      },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      include: {
        _count: { select: { liquidations: true } },
      },
    });
    res.json(periods);
  } catch (err) { next(err); }
});

// POST /api/liquidation/periods
liquidationRouter.post('/periods', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const schema = z.object({
      companyId: z.string().cuid(),
      year: z.number().int().min(2000).max(2100),
      month: z.number().int().min(1).max(12),
    });
    const { companyId, year, month } = schema.parse(req.body);
    await assertCompanyAccess(req, companyId);

    const period = await prisma.payrollPeriod.upsert({
      where: { companyId_year_month: { companyId, year, month } },
      create: { companyId, year, month },
      update: {},
    });
    res.status(201).json(period);
  } catch (err) { next(err); }
});

// DELETE /api/liquidation/periods/:id — elimina un período (y sus borradores).
// Bloquea si tiene liquidaciones confirmadas o el período está cerrado.
liquidationRouter.delete('/periods/:id', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const period = await prisma.payrollPeriod.findUnique({ where: { id: req.params.id } });
    if (!period) throw new NotFoundError('Período');
    await assertCompanyAccess(req, period.companyId);
    if (period.status === PeriodStatus.CERRADO) {
      throw new AppError(409, 'El período está cerrado; reabrilo antes de eliminarlo.');
    }
    const confirmadas = await prisma.liquidation.count({ where: { periodId: req.params.id, status: LiquidationStatus.CONFIRMADO } });
    if (confirmadas > 0) {
      throw new AppError(409, `El período tiene ${confirmadas} liquidación(es) confirmada(s). Desconfirmalas o anulalas antes de eliminar el período.`);
    }
    await prisma.$transaction([
      prisma.payrollItem.deleteMany({ where: { liquidation: { periodId: req.params.id } } }),
      prisma.payrollAdjustment.deleteMany({ where: { liquidation: { periodId: req.params.id } } }),
      prisma.liquidation.deleteMany({ where: { periodId: req.params.id } }),
      prisma.payrollPeriod.delete({ where: { id: req.params.id } }),
    ]);
    res.json({ message: 'Período eliminado' });
  } catch (err) { next(err); }
});

// POST /api/liquidation/confirm-batch { periodId } — confirma TODOS los borradores del período.
liquidationRouter.post('/confirm-batch', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { periodId } = z.object({ periodId: z.string().cuid() }).parse(req.body);
    const period = await prisma.payrollPeriod.findUnique({ where: { id: periodId } });
    if (!period) throw new NotFoundError('Período');
    await assertCompanyAccess(req, period.companyId);
    if (period.status === PeriodStatus.CERRADO) throw new AppError(409, 'El período está cerrado.');

    // Antes de confirmar, recalcular el titular del mes para que su ficto tome
    // el mayor sueldo definitivo de los trabajadores (solo su BORRADOR).
    await recalcularTitularDelPeriodo(period.companyId, period.year, period.month, req.user!.userId);

    const borradores = await prisma.liquidation.findMany({ where: { periodId, status: LiquidationStatus.BORRADOR }, select: { id: true } });
    let confirmed = 0;
    const errors: Array<{ id: string; error: string }> = [];
    for (const l of borradores) {
      try {
        await recalcularLiquidacion(l.id);
        await confirmarLiquidacion(l.id, req.user!.userId);
        confirmed++;
      } catch (e) { errors.push({ id: l.id, error: (e as Error).message }); }
    }
    res.json({ confirmed, failed: errors.length, errors });
  } catch (err) { next(err); }
});

// GET /api/liquidation/period/:id/roster — personas con ≥1 día de contrato vigente en el período.
liquidationRouter.get('/period/:id/roster', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const period = await prisma.payrollPeriod.findUnique({ where: { id: req.params.id } });
    if (!period) throw new NotFoundError('Período');
    await assertCompanyAccess(req, period.companyId);
    const monthStart = new Date(period.year, period.month - 1, 1);
    const monthEnd = new Date(period.year, period.month, 0);
    const contratos = await prisma.contrato.findMany({
      where: {
        companyId: period.companyId,
        vigenciaDesde: { lte: monthEnd },
        AND: [
          { OR: [{ vigenciaHasta: null }, { vigenciaHasta: { gte: monthStart } }] },
          { OR: [{ fechaFin: null }, { fechaFin: { gte: monthStart } }] },
          // Habilitados (activo) O dados de BAJA con fecha de egreso: así un
          // contrato de baja aparece HASTA el mes del egreso INCLUSIVE (de baja en
          // noviembre → aparece en noviembre; en diciembre ya no, por el filtro de
          // fechas de arriba). Se excluyen los inactivados por error (activo=false
          // SIN fecha de egreso). Mismo criterio que resolverContratoEnMes: lo que
          // se lista = lo que se puede liquidar.
          { OR: [{ activo: true }, { fechaFin: { not: null } }] },
        ],
      },
      select: { employeeId: true },
      distinct: ['employeeId'],
    });
    const ids = contratos.map((c) => c.employeeId);
    // Quién aparece lo decide el CONTRATO (filtro de arriba), NO el flag global de
    // la persona (employee.active): en datos migrados hay personas habilitadas con
    // un contrato activo cuyo employee.active quedó en false, y deben liquidarse
    // igual. Por eso acá NO se filtra por employee.active.
    const employees = await prisma.employee.findMany({
      where: { id: { in: ids } },
      orderBy: [{ apellido: 'asc' }, { nombre: 'asc' }],
      select: { id: true, ci: true, employeeNumber: true, nombre: true, apellido: true, active: true, cargo: true, salarioNominal: true, fechaIngreso: true },
    });
    const excluidas = new Set(
      (await prisma.periodExclusion.findMany({ where: { periodId: period.id }, select: { employeeId: true } }))
        .map((x) => x.employeeId),
    );
    res.json(employees.map((e) => ({ ...e, salarioNominal: e.salarioNominal.toString(), excluido: excluidas.has(e.id) })));
  } catch (err) { next(err); }
});

// POST /api/liquidation/period/:id/exclude { employeeId } — excluir a una persona
// de la liquidación de ESTE período (no se liquida ni se incluye en 'Generar
// todos'). Reversible. Bloquea si la persona ya tiene una liquidación en el mes.
liquidationRouter.post('/period/:id/exclude', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { employeeId } = z.object({ employeeId: z.string().cuid() }).parse(req.body);
    const period = await prisma.payrollPeriod.findUnique({ where: { id: req.params.id } });
    if (!period) throw new NotFoundError('Período');
    await assertCompanyAccess(req, period.companyId);
    const yaLiquidada = await prisma.liquidation.findFirst({ where: { periodId: period.id, employeeId } });
    if (yaLiquidada) throw new AppError(409, 'La persona ya tiene una liquidación en este período. Eliminá la liquidación primero.');
    await prisma.periodExclusion.upsert({
      where: { periodId_employeeId: { periodId: period.id, employeeId } },
      create: { periodId: period.id, employeeId, createdBy: req.user!.userId },
      update: {},
    });
    res.json({ message: 'Persona excluida del período' });
  } catch (err) { next(err); }
});

// DELETE /api/liquidation/period/:id/exclude/:employeeId — volver a incluir.
liquidationRouter.delete('/period/:id/exclude/:employeeId', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const period = await prisma.payrollPeriod.findUnique({ where: { id: req.params.id } });
    if (!period) throw new NotFoundError('Período');
    await assertCompanyAccess(req, period.companyId);
    await prisma.periodExclusion.deleteMany({ where: { periodId: period.id, employeeId: req.params.employeeId } });
    res.json({ message: 'Persona reincluida' });
  } catch (err) { next(err); }
});

// POST /api/liquidation/periods/:id/cerrar — cierra el mes (solo sin borradores).
liquidationRouter.post('/periods/:id/cerrar', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const period = await prisma.payrollPeriod.findUnique({ where: { id: req.params.id } });
    if (!period) throw new AppError(404, 'Período no encontrado');
    await assertCompanyAccess(req, period.companyId);
    const borradores = await prisma.liquidation.count({ where: { periodId: period.id, status: LiquidationStatus.BORRADOR } });
    if (borradores > 0) throw new AppError(409, `No se puede cerrar: hay ${borradores} liquidación(es) en borrador.`);
    const updated = await prisma.payrollPeriod.update({
      where: { id: period.id },
      data: { status: PeriodStatus.CERRADO, closedAt: new Date() },
    });
    res.json({ id: updated.id, status: updated.status });
  } catch (err) { next(err); }
});

// POST /api/liquidation/generate
liquidationRouter.post('/generate', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const schema = z.object({
      employeeId: z.string().cuid(),
      periodId: z.string().cuid(),
      year: z.number().int(),
      month: z.number().int().min(1).max(12),
      diasTrabajados: z.number().int().min(0).max(31).optional(),
      diasLicencia: z.number().min(0).max(31).optional(),        // días de licencia GOZADA del mes (desglosa el sueldo)
      horasTrabajadas: z.number().min(0).max(400).optional(),   // construcción: horas del mes
      jornalesDia: z.number().min(0).max(31).optional(),         // construcción: jornales (días), jornal del contrato como valor día
      jornalValorDia: z.boolean().optional(),                    // construcción: el jornal del contrato es valor DÍA (hora = jornal ÷ 8)
      cantidadesConcepto: z.record(z.number().min(0)).optional(), // cantidades por código de concepto
      horasExtraDiurnas: z.number().min(0).optional(),
      horasExtraNocturnas: z.number().min(0).optional(),
      comisiones: z.string().transform((v) => BigInt(v)).optional(),
      otrosHaberes: z.array(z.object({
        concepto: z.string(),
        descripcion: z.string(),
        amount: z.string().transform((v) => BigInt(v)),
      })).optional(),
      otrosDescuentos: z.array(z.object({
        concepto: z.string(),
        descripcion: z.string(),
        amount: z.string().transform((v) => BigInt(v)),
      })).optional(),
    });

    const input = schema.parse(req.body);

    const period = await prisma.payrollPeriod.findUnique({ where: { id: input.periodId } });
    if (!period) throw new NotFoundError('Período');
    await assertCompanyAccess(req, period.companyId);
    if (period.status === PeriodStatus.CERRADO) {
      throw new AppError(409, 'El período está cerrado y no se puede modificar');
    }

    const result = await generarLiquidacionMensual({ ...input, userId: req.user!.userId });
    // Si la empresa tiene un titular que aporta por el mayor sueldo, al
    // generar/regenerar cualquier liquidación del mes se recalcula solo su
    // BORRADOR para que tome el nuevo mayor sueldo del recibo. Idempotente
    // (regenerar el titular da el mismo resultado) y sin loop.
    await recalcularTitularDelPeriodo(period.companyId, input.year, input.month, req.user!.userId);
    const { totalHaberes, totalDescuentos, totalPatronal, liquidoPercibir, items, ...restResult } = result;
    res.json({
      ...restResult,
      totalHaberes: totalHaberes.toString(),
      totalDescuentos: totalDescuentos.toString(),
      totalPatronal: totalPatronal.toString(),
      liquidoPercibir: liquidoPercibir.toString(),
      items: items.map((item) => ({
        ...item,
        baseCalculo: item.baseCalculo?.toString() ?? null,
        amount: item.amount.toString(),
      })),
    });
  } catch (err) { next(err); }
});

// POST /api/liquidation/generate-batch  (genera para todos los contratos VIGENTES de la empresa)
liquidationRouter.post('/generate-batch', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const schema = z.object({
      companyId: z.string().cuid(),
      periodId: z.string().cuid(),
      year: z.number().int(),
      month: z.number().int().min(1).max(12),
    });
    const { companyId, periodId, year, month } = schema.parse(req.body);
    await assertCompanyAccess(req, companyId);
    // "Generar todos" liquida solo los contratos HABILITADOS (activo) que solapan
    // el mes. Los dados de baja con fecha de egreso NO se incluyen acá: su
    // liquidación del egreso (final, o mensual del mes de baja en construcción CT)
    // ya se generó automáticamente al dar la baja, y regenerar crearía una mensual
    // de más. El roster sí los MUESTRA hasta el mes del egreso (para verlos/editar
    // su liquidación), pero la generación masiva no los vuelve a liquidar.
    const monthStart = new Date(year, month - 1, 1);
    const monthEnd = new Date(year, month, 0);

    const contratos = await prisma.contrato.findMany({
      where: {
        companyId,
        activo: true,
        vigenciaDesde: { lte: monthEnd },
        AND: [
          { OR: [{ vigenciaHasta: null }, { vigenciaHasta: { gte: monthStart } }] },
          { OR: [{ fechaFin: null }, { fechaFin: { gte: monthStart } }] },
        ],
      },
      select: { employeeId: true },
      distinct: ['employeeId'],
    });

    // Saltar las personas excluidas del período (no se liquidan este mes).
    const excluidas = new Set(
      (await prisma.periodExclusion.findMany({ where: { periodId }, select: { employeeId: true } }))
        .map((x) => x.employeeId),
    );

    const results = [];
    const errors = [];

    for (const c of contratos) {
      if (excluidas.has(c.employeeId)) continue;
      try {
        const result = await generarLiquidacionMensual({
          employeeId: c.employeeId,
          periodId,
          year,
          month,
          userId: req.user!.userId,
        });
        results.push({ employeeId: c.employeeId, liquidacionId: result.liquidacionId, success: true });
      } catch (err) {
        errors.push({ employeeId: c.employeeId, error: (err as Error).message });
      }
    }

    // Una vez generados todos los trabajadores, recalcular el titular del mes
    // para que su ficto tome el mayor sueldo actualizado (solo BORRADOR).
    await recalcularTitularDelPeriodo(companyId, year, month, req.user!.userId);

    res.json({ generated: results.length, failed: errors.length, results, errors });
  } catch (err) { next(err); }
});

// POST /api/liquidation/aguinaldo
liquidationRouter.post('/aguinaldo', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const schema = z.object({
      employeeId: z.string().cuid(),
      periodId: z.string().cuid(),
      year: z.number().int(),
      month: z.number().int().min(1).max(12),
      mesesTrabajados: z.number().int().min(1).max(6).optional(),
    });
    const input = schema.parse(req.body);
    const result = await calcularAguinaldo(input);
    res.json({
      ...result,
      aguinaldoBruto: result.aguinaldoBruto.toString(),
      aguinaldoNeto: result.aguinaldoNeto.toString(),
      bpsObrero: result.bpsObrero.toString(),
      fonasa: result.fonasa.toString(),
      frl: result.frl.toString(),
      irpf: result.irpf.toString(),
      baseCalculo: result.baseCalculo.toString(),
    });
  } catch (err) { next(err); }
});

// POST /api/liquidation/licencia
liquidationRouter.post('/licencia', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const schema = z.object({
      employeeId: z.string().cuid(),
      periodId: z.string().cuid(),
      year: z.number().int(),
      month: z.number().int().min(1).max(12),
      diasHabilesTomar: z.number().min(0.01).max(31), // admite días fraccionados (ej. 8,33)
      anticipar: z.boolean().optional(),
    });
    const input = schema.parse(req.body);
    const result = await calcularLiquidacionLicencia(input);
    res.json({
      ...result,
      salarioVacacional: result.salarioVacacional.toString(),
      totalBruto: result.totalBruto.toString(),
      totalDescuentos: result.totalDescuentos.toString(),
      liquidoPercibir: result.liquidoPercibir.toString(),
    });
  } catch (err) { next(err); }
});

// POST /api/liquidation/final
liquidationRouter.post('/final', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const schema = z.object({
      employeeId: z.string().cuid(),
      periodId: z.string().cuid(),
      fechaEgreso: z.string().datetime(),
    });
    const { employeeId, periodId, fechaEgreso } = schema.parse(req.body);
    const result = await calcularLiquidacionFinal(
      employeeId, periodId, new Date(fechaEgreso), req.user!.userId,
    );
    res.json(Object.fromEntries(
      Object.entries(result).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]),
    ));
  } catch (err) { next(err); }
});

// POST /api/liquidation/:id/final-dias { diasLicencia } — regenera la
// liquidación por EGRESO con los días de licencia a pagar indicados (edita el
// cálculo automático de licencia no gozada / salario vacacional por egreso).
liquidationRouter.post('/:id/final-dias', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { diasLicencia, diasAnioAnterior } = z.object({
      diasLicencia: z.number().min(0).max(60),
      diasAnioAnterior: z.number().min(0).max(60).optional(),
    }).parse(req.body);
    const liquidation = await prisma.liquidation.findUnique({ where: { id: req.params.id }, include: { period: true } });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);
    if (liquidation.type !== LiquidationType.LIQUIDACION_FINAL) throw new AppError(409, 'Solo aplica a liquidaciones por egreso.');
    if (liquidation.status !== LiquidationStatus.BORRADOR) throw new AppError(409, 'Solo se puede editar en BORRADOR. Desconfirmá primero.');
    const snap = liquidation.parametersSnapshot as { fechaEgreso?: string } | null;
    let fechaEgreso = snap?.fechaEgreso ? new Date(snap.fechaEgreso) : null;
    if (!fechaEgreso) {
      const contrato = await prisma.contrato.findFirst({
        where: { employeeId: liquidation.employeeId, companyId: liquidation.period?.companyId ?? undefined, fechaFin: { not: null } },
        orderBy: { fechaFin: 'desc' },
      });
      fechaEgreso = contrato?.fechaFin ?? null;
    }
    if (!fechaEgreso) throw new AppError(400, 'No se pudo determinar la fecha de egreso de la liquidación.');
    await calcularLiquidacionFinal(
      liquidation.employeeId, liquidation.periodId, fechaEgreso, req.user!.userId,
      liquidation.period?.companyId ?? undefined, diasLicencia, diasAnioAnterior,
    );
    res.json({ message: 'Liquidación final actualizada' });
  } catch (err) { next(err); }
});

// GET /api/liquidation/:id/preview
liquidationRouter.get('/:id/preview', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const liquidation = await prisma.liquidation.findUnique({
      where: { id: req.params.id },
      include: {
        items: { orderBy: [{ itemType: 'asc' }, { concepto: 'asc' }] },
        adjustments: true,
        period: { include: { company: { select: { razonSocial: true, nombreFantasia: true } } } },
        employee: { select: { id: true, nombre: true, apellido: true, ci: true, employeeNumber: true } },
      },
    });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);

    // Datos laborales efectivos del contrato del mes (para el panel de edición:
    // los JORNALEROS pueden ajustar la cantidad de jornales efectivos).
    const contratoMes = await resolverContratoEnMes(
      liquidation.employeeId, liquidation.year, liquidation.month, liquidation.period?.companyId,
    );
    const salaryType = contratoMes?.salaryType ?? null;
    const jornalContrato = contratoMes?.jornal ?? null;
    const construccionPorJornal = !!(contratoMes as { construccionPorJornal?: boolean } | null)?.construccionPorJornal;

    res.json({
      ...liquidation,
      salaryType,
      construccionPorJornal,
      jornalContrato: jornalContrato != null ? jornalContrato.toString() : null,
      totalHaberes: liquidation.totalHaberes.toString(),
      totalDescuentos: liquidation.totalDescuentos.toString(),
      totalPatronal: liquidation.totalPatronal.toString(),
      liquidoPercibir: liquidation.liquidoPercibir.toString(),
      items: liquidation.items.map((i) => ({
        ...i,
        baseCalculo: i.baseCalculo?.toString() ?? null,
        amount: i.amount.toString(),
      })),
    });
  } catch (err) { next(err); }
});

// POST /api/liquidation/:id/confirm
liquidationRouter.post('/:id/confirm', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const liquidation = await prisma.liquidation.findUnique({ where: { id: req.params.id } });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);
    if (liquidation.status !== LiquidationStatus.BORRADOR) {
      throw new AppError(409, 'Solo se pueden confirmar liquidaciones en estado BORRADOR');
    }
    // Recalcular aportes sobre la base gravada actual (incluye conceptos
    // manuales gravados) antes de cerrar la liquidación.
    await recalcularLiquidacion(req.params.id);
    await confirmarLiquidacion(req.params.id, req.user!.userId);
    // Al confirmar un trabajador, refrescar el titular del mes (su BORRADOR)
    // para que su ficto tome el mayor sueldo actualizado.
    const periodConf = await prisma.payrollPeriod.findUnique({ where: { id: liquidation.periodId }, select: { companyId: true } });
    if (periodConf) await recalcularTitularDelPeriodo(periodConf.companyId, liquidation.year, liquidation.month, req.user!.userId);
    res.json({ message: 'Liquidación confirmada exitosamente' });
  } catch (err) { next(err); }
});

// POST /api/liquidation/:id/unconfirm — reabrir una liquidación (CONFIRMADO → BORRADOR)
liquidationRouter.post('/:id/unconfirm', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const liquidation = await prisma.liquidation.findUnique({
      where: { id: req.params.id },
      include: { period: true },
    });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);
    if (liquidation.status !== LiquidationStatus.CONFIRMADO) {
      throw new AppError(409, 'Solo se pueden desconfirmar liquidaciones CONFIRMADAS');
    }
    if (liquidation.period.status === PeriodStatus.CERRADO) {
      throw new AppError(409, 'El período está cerrado; no se puede desconfirmar');
    }
    await prisma.liquidation.update({
      where: { id: req.params.id },
      data: { status: LiquidationStatus.BORRADOR, confirmedAt: null, confirmedBy: null },
    });
    res.json({ message: 'Liquidación reabierta (BORRADOR)' });
  } catch (err) { next(err); }
});

// PATCH /api/liquidation/:id/fecha-pago — carga/edita la fecha de pago del recibo.
liquidationRouter.patch('/:id/fecha-pago', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const liquidation = await prisma.liquidation.findUnique({ where: { id: req.params.id } });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);
    const { fechaPago } = z.object({
      fechaPago: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().or(z.literal('')),
    }).parse(req.body);
    await prisma.liquidation.update({
      where: { id: req.params.id },
      data: { fechaPago: fechaPago ? new Date(`${fechaPago}T00:00:00`) : null },
    });
    res.json({ message: 'Fecha de pago actualizada' });
  } catch (err) { next(err); }
});

// DELETE /api/liquidation/:id — elimina una liquidación (y sus ítems/ajustes).
// Solo en BORRADOR: si está confirmada hay que desconfirmarla primero (así la
// nómina ya declarada no queda inconsistente).
liquidationRouter.delete('/:id', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const liquidation = await prisma.liquidation.findUnique({
      where: { id: req.params.id }, include: { period: { select: { companyId: true } } },
    });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);
    if (liquidation.status === LiquidationStatus.CONFIRMADO) {
      throw new AppError(409, 'La liquidación está confirmada. Desconfirmala primero para poder eliminarla.');
    }
    await prisma.$transaction([
      prisma.payrollItem.deleteMany({ where: { liquidationId: req.params.id } }),
      prisma.payrollAdjustment.deleteMany({ where: { liquidationId: req.params.id } }),
      prisma.liquidation.delete({ where: { id: req.params.id } }),
    ]);
    // Borrar un recibo cambia la base mensual: recalcular el IRPF del resto.
    await recalcularIrpfMensual(liquidation.employeeId, liquidation.year, liquidation.month, liquidation.period?.companyId);
    await recordAudit({ action: 'LIQUIDATION_DELETE', entity: 'liquidation', entityId: req.params.id, newData: { employeeId: liquidation.employeeId, type: liquidation.type, year: liquidation.year, month: liquidation.month }, req });
    res.json({ message: 'Liquidación eliminada' });
  } catch (err) { next(err); }
});

// POST /api/liquidation/:id/cancel
liquidationRouter.post('/:id/cancel', authenticate, requireRole(UserRole.ADMIN), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const liquidation = await prisma.liquidation.findUnique({
      where: { id: req.params.id }, include: { period: { select: { companyId: true } } },
    });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);
    if (liquidation.status === LiquidationStatus.ANULADO) {
      throw new AppError(409, 'La liquidación ya está anulada');
    }
    await prisma.liquidation.update({
      where: { id: req.params.id },
      data: { status: LiquidationStatus.ANULADO },
    });
    // Anular saca el recibo de la base mensual: recalcular el IRPF del resto.
    await recalcularIrpfMensual(liquidation.employeeId, liquidation.year, liquidation.month, liquidation.period?.companyId);
    await recordAudit({ action: 'LIQUIDATION_CANCEL', entity: 'liquidation', entityId: req.params.id, newData: { employeeId: liquidation.employeeId, type: liquidation.type, year: liquidation.year, month: liquidation.month }, req });
    res.json({ message: 'Liquidación anulada exitosamente' });
  } catch (err) { next(err); }
});

// GET /api/liquidation/:id/recibo
liquidationRouter.get('/:id/recibo', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const liquidation = await prisma.liquidation.findUnique({
      where: { id: req.params.id },
      include: {
        items: { orderBy: [{ itemType: 'asc' }] },
        period: true,
      },
    });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);

    const employee = await prisma.employee.findUnique({
      where: { id: liquidation.employeeId },
      include: { company: true },
    });
    if (!employee) throw new NotFoundError('Empleado');

    // Contrato vigente (para Nº de contrato, cargo, sector, horario en el recibo).
    const contrato = await prisma.contrato.findFirst({
      where: { employeeId: employee.id, companyId: liquidation.period?.companyId ?? employee.companyId ?? undefined },
      orderBy: { vigenciaDesde: 'desc' },
    });

    const pdfBuffer = await generateReciboPDF(liquidation, employee, contrato);
    const nombreArchivo = `${reciboFilename(liquidation, employee)}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${nombreArchivo.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(nombreArchivo)}`);
    res.send(pdfBuffer);
  } catch (err) { next(err); }
});

// Recalcula los totales de una liquidación a partir de sus ítems.
async function recalcularTotales(liquidationId: string): Promise<void> {
  const items = await prisma.payrollItem.findMany({
    where: { liquidationId },
    select: { itemType: true, amount: true },
  });
  let haberes = 0n, descuentos = 0n, patronal = 0n;
  for (const it of items) {
    if (it.itemType === 'HABER') haberes += it.amount;
    else if (it.itemType === 'DESCUENTO_OBRERO') descuentos += it.amount;
    else if (it.itemType === 'APORTE_PATRONAL') patronal += it.amount;
  }
  await prisma.liquidation.update({
    where: { id: liquidationId },
    data: { totalHaberes: haberes, totalDescuentos: descuentos, totalPatronal: patronal, liquidoPercibir: haberes - descuentos },
  });
}

// Recalcula un AGUINALDO sobre su importe ACTUAL, y recomputa los descuentos
// (jubilatorio topeado a la mitad, FONASA 3%, FRL, IRPF). Dos modos:
//  • AUTOMÁTICO (por defecto): re-deriva el importe del aguinaldo desde las
//    mensuales ACTUALES del semestre (Total de Haberes / 12), así se actualiza si
//    se corrigen las mensuales.
//  • MANUAL (el usuario editó el importe → flag `aguinaldoManual`): se RESPETA el
//    importe cargado y solo se recomputan los descuentos sobre él.
// Conserva los conceptos manuales (ajustes, retención judicial, viáticos, etc.) y
// los haberes gravados manuales entran a la base. Solo recalcula en BORRADOR.
async function recalcularAguinaldoInterna(liquidationId: string): Promise<void> {
  const liq = await prisma.liquidation.findUnique({
    where: { id: liquidationId },
    include: { items: true, period: { include: { company: true } } },
  });
  if (!liq) return;
  if (liq.status !== LiquidationStatus.BORRADOR) { await recalcularTotales(liquidationId); return; }
  const employee = await prisma.employee.findUnique({ where: { id: liq.employeeId } });
  if (!employee) { await recalcularTotales(liquidationId); return; }

  const aguinaldoItem = liq.items.find((i) => i.concepto === 'AGUINALDO');
  const detAg = aguinaldoItem?.calculationDetail as { aguinaldoManual?: boolean } | null | undefined;
  const esManual = detAg?.aguinaldoManual === true;

  // AUTOMÁTICO: refrescar el importe del aguinaldo desde las mensuales del semestre.
  // MANUAL: respetar el importe cargado por el usuario.
  if (!esManual && aguinaldoItem) {
    const { bruto, sumaHaberesSemestre, mesesConsiderados } =
      await calcularAguinaldoBrutoSemestre(liq.employeeId, liq.year, liq.month);
    if (mesesConsiderados > 0) {
      await prisma.payrollItem.update({ where: { id: aguinaldoItem.id }, data: { amount: bruto, baseCalculo: sumaHaberesSemestre } });
      aguinaldoItem.amount = bruto; // para la base de abajo
    }
  }

  // Base gravada del aguinaldo = aguinaldo (editado o refrescado) + haberes gravados
  // manuales. Se excluyen los no gravados (reintegros, viáticos, ajustes no gravados).
  let base = 0n;
  for (const it of liq.items) {
    if (it.itemType !== ItemType.HABER) continue;
    if (it.concepto === 'FALTAS' || it.concepto === 'HORAS_TARDE') { base += it.amount; continue; }
    if (HABER_NO_GRAVADO.has(it.concepto)) continue;
    base += it.amount;
  }

  const asOf = new Date(liq.year, liq.month - 1, 1);
  const params = await parametersService.getPayrollParameters(asOf);
  const bseRate = liq.period?.company?.bseRate ?? 0;
  const companyId = liq.period?.companyId;
  const contratoMes = companyId ? await resolverContratoEnMes(liq.employeeId, liq.year, liq.month, companyId) : null;
  const cargasFonasa = fonasaCargasDeSeguroSalud(contratoMes?.seguroSalud);
  const fonasaHijos = cargasFonasa ? (cargasFonasa.hijos ? 1 : 0) : employee.hijosACargo;
  const fonasaConyuge = cargasFonasa ? cargasFonasa.conyuge : employee.conyugeACargo;

  // Aportes sobre la base del aguinaldo: jubilatorio con TOPE A LA MITAD (MAXAPJ/2).
  const obreros = calcularAportesObreros({ salarioNominal: base, hijosACargo: fonasaHijos, conyugeACargo: fonasaConyuge, params, bseRateEmpresa: bseRate, topeJubilatorioMedio: true });
  const patronales = calcularAportesPatronales({ salarioNominal: base, hijosACargo: fonasaHijos, conyugeACargo: fonasaConyuge, params, bseRateEmpresa: bseRate });
  // FONASA del aguinaldo: SOLO el 3% (el ADICIONAL se cobra en la mensualidad de
  // junio/diciembre). El adicional figura en 0 (estilo GNS).
  const fonasa3 = applyRate(base, params.fonasaBasicRate);
  const irpf = calcularIrpfAguinaldo(base, obreros.jubilatorio, fonasa3, params);

  const descuentos: Array<{ concepto: string; descripcion: string; baseCalculo: bigint; rate: number | null; amount: bigint; detail?: Prisma.InputJsonValue }> = [
    { concepto: 'BPS_JUBILATORIO', descripcion: 'BPS Jubilatorio sobre aguinaldo', baseCalculo: obreros.baseJubilatorio, rate: params.bpsJubilatorioRate, amount: obreros.jubilatorio },
    { concepto: 'FONASA', descripcion: 'FONASA (Seguro por Enfermedad) sobre aguinaldo', baseCalculo: base, rate: params.fonasaBasicRate, amount: fonasa3, detail: { soloSeguro: true, adicionalEnMensualidad: true } as unknown as Prisma.InputJsonValue },
    { concepto: 'FONASA_ADICIONAL', descripcion: 'Adicional FONASA', baseCalculo: base, rate: 0, amount: 0n, detail: { adicionalEnMensualidad: true } as unknown as Prisma.InputJsonValue },
    { concepto: 'FRL', descripcion: 'Fondo de Reconversión Laboral sobre aguinaldo', baseCalculo: base, rate: params.frlObreroRate, amount: obreros.frl },
    { concepto: 'IRPF', descripcion: 'IRPF sobre aguinaldo', baseCalculo: base, rate: null, amount: irpf },
  ];
  for (const d of descuentos) {
    const item = liq.items.find((i) => i.concepto === d.concepto && i.itemType === ItemType.DESCUENTO_OBRERO);
    const dataItem = { baseCalculo: d.baseCalculo, rate: d.rate, amount: d.amount, descripcion: d.descripcion, calculationDetail: (d.detail ?? Prisma.DbNull) as Prisma.InputJsonValue };
    if (item) await prisma.payrollItem.update({ where: { id: item.id }, data: dataItem });
    else await prisma.payrollItem.create({ data: { liquidationId, employeeId: liq.employeeId, itemType: ItemType.DESCUENTO_OBRERO, concepto: d.concepto, ...dataItem } });
  }
  // Patronal BPS IVS sobre la base.
  const patItem = liq.items.find((i) => i.concepto === 'BPS_IVS_PATRONAL' && i.itemType === ItemType.APORTE_PATRONAL);
  const patData = { baseCalculo: base, rate: params.bpsIvsPatronalRate, amount: patronales.bpsIvs, descripcion: 'BPS IVS Patronal sobre aguinaldo' };
  if (patItem) await prisma.payrollItem.update({ where: { id: patItem.id }, data: patData });
  else await prisma.payrollItem.create({ data: { liquidationId, employeeId: liq.employeeId, itemType: ItemType.APORTE_PATRONAL, concepto: 'BPS_IVS_PATRONAL', ...patData } });

  await recalcularTotales(liquidationId);
}

// Conceptos HABER que NO entran a la base de aportes (no gravados).
const HABER_NO_GRAVADO = new Set(['SALARIO_VACACIONAL', 'AJUSTE_NO_GRAVADO', 'REINTEGRO_GASTOS', 'VIATICOS']);

// Conceptos HABER EXENTOS de aportes SOLO en la liquidación FINAL: la
// indemnización (IPD), la licencia no gozada y el salario vacacional por egreso
// van sin descuentos. La ÚNICA partida gravada de la final es el aguinaldo por
// egreso (más cualquier haber gravado que se agregue a mano).
const FINAL_HABER_EXENTO = new Set([
  'INDEMNIZACION', 'LICENCIA_NO_GOZADA', 'LICENCIA_PENDIENTE', 'PREAVISO',
  // Incidencias del IPD: exentas de aportes (como la indemnización que las genera).
  'INC_IPD_AGUINALDO', 'INC_IPD_LICENCIA', 'INC_IPD_SV',
]);

// Recalcula los DESCUENTOS de una LIQUIDACIÓN FINAL sobre su base gravada ACTUAL.
// Así, al editar el importe del AGUINALDO por egreso, los aportes (jubilatorio con
// tope/2, FONASA, adicional, FRL, IRPF) se recalculan tomando el nuevo valor como
// base. La licencia no gozada, el salario vacacional y la indemnización siguen
// EXENTOS. Los ítems de descuento se crean si faltan.
async function recalcularFinalInterna(liquidationId: string): Promise<void> {
  const liq = await prisma.liquidation.findUnique({
    where: { id: liquidationId },
    include: { items: true, period: { include: { company: true } } },
  });
  if (!liq) return;
  const employee = await prisma.employee.findUnique({ where: { id: liq.employeeId } });
  if (!employee) { await recalcularTotales(liquidationId); return; }

  const asOf = new Date(liq.year, liq.month - 1, 1);
  const params = await parametersService.getPayrollParameters(asOf);
  const companyId = liq.period?.companyId;
  const bseRate = liq.period?.company?.bseRate ?? 0;

  // Base gravada = haberes gravados (aguinaldo + manuales gravados). Exentos:
  // indemnización, licencia no gozada, salario vacacional (y no gravados comunes).
  let base = 0n;
  for (const it of liq.items) {
    if (it.itemType !== ItemType.HABER) continue;
    if (FINAL_HABER_EXENTO.has(it.concepto)) continue;
    if (HABER_NO_GRAVADO.has(it.concepto)) continue;
    base += it.amount;
  }

  // Adicional FONASA según el Seguro de Salud (Tabla 8) del contrato del mes.
  const contratoMes = companyId ? await resolverContratoEnMes(liq.employeeId, liq.year, liq.month, companyId) : null;
  const cargasFonasa = fonasaCargasDeSeguroSalud(contratoMes?.seguroSalud);
  const fonasaHijos = cargasFonasa ? (cargasFonasa.hijos ? 1 : 0) : employee.hijosACargo;
  const fonasaConyuge = cargasFonasa ? cargasFonasa.conyuge : employee.conyugeACargo;

  const obreros = calcularAportesObreros({ salarioNominal: base, hijosACargo: fonasaHijos, conyugeACargo: fonasaConyuge, params, bseRateEmpresa: bseRate, topeJubilatorioMedio: true });
  const patronales = calcularAportesPatronales({ salarioNominal: base, hijosACargo: fonasaHijos, conyugeACargo: fonasaConyuge, params, bseRateEmpresa: bseRate });
  const irpf = calcularIrpfMensual({
    salarioNominal: base,
    fonasaMensual: obreros.fonasaTotal,
    bpsMensual: obreros.jubilatorio,
    hijosACargo: employee.hijosACargo,
    hijosDiscapacitados: employee.hijosDiscapacitados,
    conyugeACargo: employee.conyugeACargo,
    params,
  });

  const descuentos: Array<{ concepto: string; descripcion: string; baseCalculo: bigint; rate: number | null; amount: bigint }> = [
    { concepto: 'BPS_JUBILATORIO', descripcion: 'BPS Jubilatorio', baseCalculo: obreros.baseJubilatorio, rate: params.bpsJubilatorioRate, amount: obreros.jubilatorio },
    { concepto: 'FONASA', descripcion: 'FONASA (Seguro por Enfermedad)', baseCalculo: base, rate: obreros.detail.fonasaSeguroRate, amount: obreros.fonasaBasico },
    { concepto: 'FONASA_ADICIONAL', descripcion: 'Adicional FONASA', baseCalculo: base, rate: obreros.detail.fonasaAdicionalRate, amount: obreros.fonasaFamilia },
    { concepto: 'FRL', descripcion: 'Fondo de Reconversión Laboral', baseCalculo: base, rate: params.frlObreroRate, amount: obreros.frl },
    { concepto: 'IRPF', descripcion: 'IRPF', baseCalculo: base, rate: null, amount: irpf.retencionMensual },
  ];
  for (const d of descuentos) {
    const item = liq.items.find((i) => i.concepto === d.concepto && i.itemType === ItemType.DESCUENTO_OBRERO);
    if (item) {
      await prisma.payrollItem.update({ where: { id: item.id }, data: { baseCalculo: d.baseCalculo, rate: d.rate, amount: d.amount, descripcion: d.descripcion } });
    } else {
      await prisma.payrollItem.create({
        data: { liquidationId, employeeId: liq.employeeId, itemType: ItemType.DESCUENTO_OBRERO, concepto: d.concepto, descripcion: d.descripcion, baseCalculo: d.baseCalculo, rate: d.rate, amount: d.amount },
      });
    }
  }

  // recalcularTotales pone totalPatronal en 0 (la final no lleva ítems patronales);
  // se fija el patronal recalculado después de re-sumar los totales.
  await recalcularTotales(liquidationId);
  await prisma.liquidation.update({ where: { id: liquidationId }, data: { totalPatronal: patronales.total } });
}

// Para liquidaciones MENSUALES, recomputa los aportes legales (BPS/FONASA/FRL/
// IRPF + patronales) sobre la base gravada ACTUAL — así los conceptos manuales
// gravados (p. ej. prima por antigüedad) entran al monto imponible. Luego
// recalcula los totales. Para otros tipos, solo recalcula totales.
// Wrapper: recalcula el recibo y, al final, el IRPF MENSUAL acumulado del
// trabajador (todos sus recibos del mes), que es la fuente de verdad del IRPF.
async function recalcularLiquidacion(liquidationId: string): Promise<void> {
  await recalcularLiquidacionInterna(liquidationId);
  const liq = await prisma.liquidation.findUnique({
    where: { id: liquidationId },
    select: { employeeId: true, year: true, month: true, period: { select: { companyId: true } } },
  });
  if (liq) await recalcularIrpfMensual(liq.employeeId, liq.year, liq.month, liq.period?.companyId);
}

async function recalcularLiquidacionInterna(liquidationId: string): Promise<void> {
  const liq = await prisma.liquidation.findUnique({
    where: { id: liquidationId },
    include: { items: true, period: { include: { company: true } } },
  });
  if (!liq) return;
  // Liquidación FINAL: recalcular los descuentos sobre la base gravada actual
  // (aguinaldo por egreso editable). Los demás tipos solo re-suman totales.
  if (liq.type === LiquidationType.LIQUIDACION_FINAL) { await recalcularFinalInterna(liquidationId); return; }
  // AGUINALDO: re-derivar la BASE desde las mensuales ACTUALES del semestre (no
  // quedarse con la base congelada al generarlo), igual que la mensual re-deriva su
  // base gravada. Así, si se corrigen las mensuales, al recalcular el aguinaldo toma
  // el Total de Haberes actualizado y recomputa los descuentos.
  if (liq.type === LiquidationType.AGUINALDO) { await recalcularAguinaldoInterna(liquidationId); return; }
  if (liq.type !== LiquidationType.MENSUAL) { await recalcularTotales(liquidationId); return; }

  // Liquidación de TITULAR unipersonal (sueldo ficto): los aportes son los del
  // régimen patronal (22,5% + FRL + cuota fija FONASA) — NO se recalculan con
  // las tasas de dependientes; solo se rehacen los totales.
  // (No se tocan ni los ítems ni los totales: en el titular el Total de
  // Haberes queda en 0 con líquido negativo — recalcular totales lo rompería.)
  const snapTitular = liq.parametersSnapshot as { titularUnipersonal?: boolean } | null;
  if (snapTitular?.titularUnipersonal) return;

  const employee = await prisma.employee.findUnique({ where: { id: liq.employeeId } });
  if (!employee) { await recalcularTotales(liquidationId); return; }

  const asOf = new Date(liq.year, liq.month - 1, 1);
  const params = await parametersService.getPayrollParameters(asOf);
  const bseRate = liq.period?.company?.bseRate ?? 0;

  // Gravado de los conceptos configurados de la empresa (por código).
  const companyId = liq.period?.companyId;
  const conceptos = companyId
    ? await prisma.concepto.findMany({ where: { OR: [{ companyId }, { companyId: null }] }, select: { codigo: true, gravado: true } })
    : [];
  const gravadoPorCodigo = new Map(conceptos.map((c) => [c.codigo, c.gravado]));

  // Contrato vigente del mes (seguro de salud del adicional FONASA y fecha de
  // ingreso de la prima por antigüedad).
  const contratoMes = companyId ? await resolverContratoEnMes(liq.employeeId, liq.year, liq.month, companyId) : null;

  // GRUPO 21: la PRIMA POR ANTIGÜEDAD viene precargada junto con el sueldo.
  // Si la liquidación se generó sin ella (borradores previos) o cambió el
  // sueldo básico, acá se crea o se actualiza con el porcentaje correcto
  // (0,5% por año completo, tope 5%) antes de recalcular los aportes.
  if (liq.period?.company && grupoConsejoDeEmpresa(liq.period.company) === 21) {
    const ingreso = contratoMes?.fechaIngreso ?? employee.fechaIngreso;
    const baseSueldo = liq.items
      .filter((i) => i.itemType === ItemType.HABER && (i.concepto === 'SUELDO_BASICO' || i.concepto === 'LICENCIA_GOZADA'))
      .reduce((sum, i) => sum + i.amount, 0n);
    const prima = ingreso && baseSueldo > 0n
      ? calcularPrimaAntiguedad(ingreso, liq.year, liq.month, baseSueldo)
      : null;
    const primaItem = liq.items.find((i) => i.concepto === 'PRIMA_ANTIGUEDAD');
    if (prima) {
      const data = { descripcion: prima.descripcion, baseCalculo: baseSueldo, rate: prima.rate, amount: prima.amount };
      if (primaItem) {
        await prisma.payrollItem.update({ where: { id: primaItem.id }, data });
        primaItem.amount = prima.amount; // que la base gravada de abajo use el valor nuevo
      } else {
        const creado = await prisma.payrollItem.create({
          data: { liquidationId, employeeId: liq.employeeId, itemType: ItemType.HABER, concepto: 'PRIMA_ANTIGUEDAD', ...data },
        });
        liq.items.push(creado);
      }
    }
  }

  // MI CASA SOCIEDAD ANÓNIMA: PRIMA POR ANTIGÜEDAD, por defecto 10% del sueldo
  // básico, precargada junto con el sueldo (aplica solo a esta empresa; no toca
  // la prima progresiva del grupo 21). Si el usuario la editó a mano (fijó el
  // monto base y el porcentaje desde la pantalla), la línea queda marcada como
  // manual y NO se pisa: se respeta el valor cargado. Si no la editó, se
  // crea/actualiza con el 10% del básico (útil si cambió el sueldo).
  if (liq.period?.company && esMiCasaSA(liq.period.company)) {
    const primaItem = liq.items.find((i) => i.concepto === 'PRIMA_ANTIGUEDAD');
    const detalle = primaItem?.calculationDetail as { primaManual?: boolean } | null | undefined;
    const editadaManual = detalle?.primaManual === true;
    if (!editadaManual) {
      const baseSueldo = liq.items
        .filter((i) => i.itemType === ItemType.HABER && (i.concepto === 'SUELDO_BASICO' || i.concepto === 'LICENCIA_GOZADA'))
        .reduce((sum, i) => sum + i.amount, 0n);
      if (baseSueldo > 0n) {
        const primaRate = 1000; // 10%
        const data = { descripcion: 'Prima por Antigüedad (10%)', baseCalculo: baseSueldo, rate: primaRate, amount: applyRate(baseSueldo, primaRate) };
        if (primaItem) {
          await prisma.payrollItem.update({ where: { id: primaItem.id }, data });
          primaItem.amount = data.amount; // que la base gravada de abajo use el valor nuevo
        } else {
          const creado = await prisma.payrollItem.create({
            data: { liquidationId, employeeId: liq.employeeId, itemType: ItemType.HABER, concepto: 'PRIMA_ANTIGUEDAD', ...data },
          });
          liq.items.push(creado);
        }
      }
    }
  }

  // Base gravada = suma de los HABER gravados (incluye los manuales por defecto).
  let baseGravada = 0n;
  for (const it of liq.items) {
    if (it.itemType !== ItemType.HABER) continue;
    let gravado: boolean;
    // FALTAS es un haber negativo que SÍ integra la base imponible: reduce el
    // nominal sobre el que se calculan los aportes (aunque el catálogo la marque
    // como no gravada, porque ahí figura del lado de los descuentos).
    if (it.concepto === 'FALTAS' || it.concepto === 'HORAS_TARDE') gravado = true;
    // Exentos de aportes (CESS): no gravados del laudo/manuales + partidas de
    // EGRESO (indemnización, licencia no gozada / del año anterior, preaviso),
    // tanto las del cálculo automático de la final como las cargadas a mano.
    else if (HABER_NO_GRAVADO.has(it.concepto) || FINAL_HABER_EXENTO.has(it.concepto)) gravado = false;
    else if (gravadoPorCodigo.has(it.concepto)) gravado = gravadoPorCodigo.get(it.concepto)!;
    else gravado = true;
    if (gravado) baseGravada += it.amount;
  }

  // Junio/diciembre: el adicional FONASA del aguinaldo se cobra en la mensualidad
  // (base = nominal del mes + aguinaldo del semestre).
  const fonasaAdicionalExtraBase = (liq.month === 6 || liq.month === 12)
    ? (await calcularAguinaldoBrutoSemestre(liq.employeeId, liq.year, liq.month)).bruto
    : 0n;

  // Adicional FONASA según el Seguro de Salud (Tabla 8) del contrato vigente del
  // mes; si el código no lo determina, se usan los datos del empleado.
  const cargasFonasa = fonasaCargasDeSeguroSalud(contratoMes?.seguroSalud);
  const fonasaHijos = cargasFonasa ? (cargasFonasa.hijos ? 1 : 0) : employee.hijosACargo;
  const fonasaConyuge = cargasFonasa ? cargasFonasa.conyuge : employee.conyugeACargo;

  const obreros = calcularAportesObreros({ salarioNominal: baseGravada, hijosACargo: fonasaHijos, conyugeACargo: fonasaConyuge, params, bseRateEmpresa: bseRate, fonasaAdicionalExtraBase });
  const patronales = calcularAportesPatronales({ salarioNominal: baseGravada, fonasaFamilia: employee.fonasaFamilia, params, bseRateEmpresa: bseRate, fonasaPatronalRate: 500 });
  const irpf = calcularIrpfMensual({
    salarioNominal: baseGravada,
    fonasaMensual: obreros.fonasaTotal,
    bpsMensual: obreros.jubilatorio,
    hijosACargo: employee.hijosACargo,
    hijosDiscapacitados: employee.hijosDiscapacitados,
    conyugeACargo: employee.conyugeACargo,
    params,
  });

  const updates: Array<{ concepto: string; amount: bigint; rate?: number; descripcion: string }> = [
    { concepto: 'BPS_JUBILATORIO', amount: obreros.jubilatorio, rate: params.bpsJubilatorioRate, descripcion: 'BPS Jubilatorio' },
    // FONASA (Seguro por Enfermedad): 3% fijo sobre el total de haberes.
    { concepto: 'FONASA', amount: obreros.fonasaBasico, rate: obreros.detail.fonasaSeguroRate, descripcion: 'FONASA (Seguro por Enfermedad)' },
    { concepto: 'FRL', amount: obreros.frl, rate: params.frlObreroRate, descripcion: 'Fondo de Reconversión Laboral' },
    { concepto: 'BPS_IVS_PATRONAL', amount: patronales.bpsIvs, rate: params.bpsIvsPatronalRate, descripcion: 'BPS IVS Patronal' },
    { concepto: 'FONASA_PATRONAL', amount: patronales.fonasa, descripcion: 'FONASA Patronal' },
    { concepto: 'FRL_PATRONAL', amount: patronales.frl, rate: params.frlPatronalRate, descripcion: 'Fondo de Reconversión Laboral (Patronal)' },
    { concepto: 'BSE', amount: patronales.bse, rate: bseRate, descripcion: 'BSE — Seguro de Accidentes del Trabajo' },
  ];
  for (const u of updates) {
    const item = liq.items.find((i) => i.concepto === u.concepto);
    if (item) {
      await prisma.payrollItem.update({
        where: { id: item.id },
        data: { baseCalculo: baseGravada, amount: u.amount, descripcion: u.descripcion, ...(u.rate !== undefined ? { rate: u.rate } : {}) },
      });
    }
  }

  // BPS Jubilatorio: reflejar la base topeada (tope jubilatorio) en el ítem.
  const jubItem = liq.items.find((i) => i.concepto === 'BPS_JUBILATORIO');
  if (jubItem) {
    await prisma.payrollItem.update({ where: { id: jubItem.id }, data: { baseCalculo: obreros.baseJubilatorio } });
  }

  // Adicional FONASA: partida separada. Su base incluye el aguinaldo en junio/
  // diciembre. SIEMPRE figura en el recibo (aun en 0, estilo GNS), así que se
  // crea/actualiza también cuando queda en 0.
  const adicionalItem = liq.items.find((i) => i.concepto === 'FONASA_ADICIONAL');
  const adicData = {
    baseCalculo: obreros.detail.fonasaAdicionalBase,
    rate: obreros.detail.fonasaAdicionalRate,
    amount: obreros.fonasaFamilia,
    descripcion: 'Adicional FONASA',
  };
  if (adicionalItem) {
    await prisma.payrollItem.update({ where: { id: adicionalItem.id }, data: adicData });
  } else {
    await prisma.payrollItem.create({
      data: { liquidationId, employeeId: liq.employeeId, itemType: ItemType.DESCUENTO_OBRERO, concepto: 'FONASA_ADICIONAL', ...adicData },
    });
  }

  // El IRPF SIEMPRE figura (aun en 0,00): se crea aunque la retención sea cero.
  const irpfItem = liq.items.find((i) => i.concepto === 'IRPF');
  if (irpfItem) {
    await prisma.payrollItem.update({ where: { id: irpfItem.id }, data: { baseCalculo: baseGravada, amount: irpf.retencionMensual } });
  } else {
    await prisma.payrollItem.create({
      data: {
        liquidationId, employeeId: liq.employeeId, itemType: ItemType.DESCUENTO_OBRERO,
        concepto: 'IRPF', descripcion: 'IRPF — Impuesto a la Renta de las Personas Físicas (Cat. II)',
        baseCalculo: baseGravada, amount: irpf.retencionMensual,
      },
    });
  }

  // Fondo Social / Fondo de Vivienda (construcción): re-aplicar la fórmula GNS
  // "ApliAFondos" = Total de Haberes − aportes BPS teóricos (tasas × nominal
  // gravado, jubilatorio sobre la base topeada, sin redondear cada partida) −
  // IRPF, así los conceptos manuales gravados mueven también estos fondos.
  const fondoItems = liq.items.filter((i) => i.concepto === 'FONDO_SOCIAL' || i.concepto === 'FONDO_VIVIENDA');
  if (fondoItems.length > 0) {
    // El Reintegro de Gastos (y los ajustes no gravados) quedan FUERA de la
    // base ApliAFondos: no son materia gravada de los fondos de la construcción.
    const totalHaberesMes = liq.items
      .filter((i) => i.itemType === ItemType.HABER && !['REINTEGRO_GASTOS', 'AJUSTE_NO_GRAVADO', 'VIATICOS'].includes(i.concepto))
      .reduce((s, i) => s + i.amount, 0n);
    // En aportación CONSTRUCCIÓN (CT) el worker no paga jubilatorio ni FONASA
    // seguro, así que NO se restan de la base de los fondos (solo adicional + FRL).
    const esAportacionCT = liq.period?.company?.tipoAporte === TIPO_APORTE_CONSTRUCCION;
    const rateFonasaFrl = BigInt((esAportacionCT ? 0 : obreros.detail.fonasaSeguroRate) + obreros.detail.fonasaAdicionalRate + params.frlObreroRate);
    const jubTerm = esAportacionCT ? 0n : obreros.baseJubilatorio * BigInt(params.bpsJubilatorioRate);
    const apliAFondos = divRoundHalfUp(
      totalHaberesMes * 10000n
        - jubTerm
        - baseGravada * rateFonasaFrl
        - irpf.retencionMensual * 10000n,
      10000n,
    );
    const baseFondo = apliAFondos > 0n ? apliAFondos : 0n;
    for (const fi of fondoItems) {
      // El rate del ítem está en cienmilésimas (PORCENTAJE_CIENMIL): % × 10.000.
      const amount = divRoundHalfUp(baseFondo * BigInt(fi.rate ?? 0), 1000000n);
      await prisma.payrollItem.update({ where: { id: fi.id }, data: { baseCalculo: baseFondo, amount } });
    }
  }

  // RETENCIÓN JUDICIAL (embargo): descuento = % × Total de Haberes. Se recalcula
  // acá para seguir el total de haberes vigente (si cambian los haberes o se
  // agregó/editó la prima, la retención se ajusta). No afecta la base gravada ni
  // los aportes: se aplica sobre el líquido, después de impuestos.
  const retenciones = liq.items.filter((i) => i.concepto === 'RETENCION_JUDICIAL');
  if (retenciones.length > 0) {
    const totalHaberes = liq.items
      .filter((i) => i.itemType === ItemType.HABER)
      .reduce((s, i) => s + i.amount, 0n);
    for (const ret of retenciones) {
      await prisma.payrollItem.update({
        where: { id: ret.id },
        data: { baseCalculo: totalHaberes, amount: applyRate(totalHaberes, ret.rate ?? 0) },
      });
    }
  }

  await recalcularTotales(liquidationId);
}

// POST /api/liquidation/:id/item — agregar un concepto manual (suma o resta) y recalcular
liquidationRouter.post('/:id/item', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const schema = z.object({
      descripcion: z.string().min(1),
      monto: z.number().positive().optional(),      // en pesos (o usar cantidad para faltas)
      cantidad: z.number().positive().optional(),   // cantidad de faltas (días); el monto se calcula solo
      porcentaje: z.number().nonnegative().max(100).optional(), // retención judicial: % sobre el total de haberes
      itemType: z.enum(['HABER', 'DESCUENTO_OBRERO']),
      gravado: z.boolean().optional(),              // solo aplica a HABER; por defecto gravado
    });
    const data = schema.parse(req.body);

    const liquidation = await prisma.liquidation.findUnique({ where: { id: req.params.id } });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);
    if (liquidation.status !== LiquidationStatus.BORRADOR) {
      throw new AppError(409, 'Solo se pueden agregar conceptos a liquidaciones en BORRADOR. Desconfirmá primero.');
    }

    // PRIMA POR ANTIGÜEDAD: al elegirla del desplegable NO se pide monto — se
    // calcula sola (0,5% del sueldo básico del mes por año completo desde la
    // fecha de ingreso del contrato, tope 5%), en cualquier empresa.
    if (data.itemType === 'HABER' && /prima.*antig/i.test(data.descripcion)) {
      const liqFull = await prisma.liquidation.findUnique({
        where: { id: liquidation.id },
        include: { items: true, period: true },
      });
      const empleado = await prisma.employee.findUnique({ where: { id: liquidation.employeeId } });
      const contratoMes = liqFull?.period
        ? await resolverContratoEnMes(liquidation.employeeId, liquidation.year, liquidation.month, liqFull.period.companyId)
        : null;
      const ingreso = contratoMes?.fechaIngreso ?? empleado?.fechaIngreso;
      if (!ingreso) throw new AppError(400, 'El contrato no tiene fecha de ingreso: cargala para calcular la prima por antigüedad.');
      const baseSueldo = (liqFull?.items ?? [])
        .filter((i) => i.itemType === ItemType.HABER && (i.concepto === 'SUELDO_BASICO' || i.concepto === 'LICENCIA_GOZADA'))
        .reduce((sum, i) => sum + i.amount, 0n);
      const prima = calcularPrimaAntiguedad(ingreso, liquidation.year, liquidation.month, baseSueldo);
      const existente = (liqFull?.items ?? []).find((i) => i.concepto === 'PRIMA_ANTIGUEDAD');
      const dataItem = { descripcion: prima.descripcion, baseCalculo: baseSueldo, rate: prima.rate, amount: prima.amount };
      if (existente) {
        await prisma.payrollItem.update({ where: { id: existente.id }, data: dataItem });
      } else {
        await prisma.payrollItem.create({
          data: { liquidationId: liquidation.id, employeeId: liquidation.employeeId, itemType: ItemType.HABER, concepto: 'PRIMA_ANTIGUEDAD', ...dataItem },
        });
      }
      await recalcularLiquidacion(liquidation.id);
      res.status(201).json({
        message: prima.rate > 0
          ? `Prima por antigüedad calculada: ${prima.rate / 100}% (${prima.anios} años)`
          : 'Prima en 0: rige a partir del segundo año de trabajo (el primer año no genera prima)',
      });
      return;
    }

    // RETENCIÓN JUDICIAL (embargo): descuento con PORCENTAJE editable calculado
    // sobre el TOTAL DE HABERES del mes. Se pide el %, y el monto = % × total de
    // haberes. Se recalcula solo si cambian los haberes (ver recalcularLiquidación).
    if (data.itemType === 'DESCUENTO_OBRERO' && /retenci[oó]n\s+judicial/i.test(data.descripcion)) {
      if (data.porcentaje === undefined) throw new AppError(400, 'Indicá el porcentaje de la retención judicial.');
      const liqFull = await prisma.liquidation.findUnique({ where: { id: liquidation.id }, include: { items: true } });
      const totalHaberes = (liqFull?.items ?? [])
        .filter((i) => i.itemType === ItemType.HABER)
        .reduce((s, i) => s + i.amount, 0n);
      const rateBp = Math.round(data.porcentaje * 100);
      await prisma.payrollItem.create({
        data: {
          liquidationId: liquidation.id, employeeId: liquidation.employeeId,
          itemType: ItemType.DESCUENTO_OBRERO, concepto: 'RETENCION_JUDICIAL',
          descripcion: `Retención Judicial (${data.porcentaje}%)`,
          baseCalculo: totalHaberes, rate: rateBp, amount: applyRate(totalHaberes, rateBp),
          calculationDetail: { retencionJudicial: true, rateBp } as unknown as Prisma.InputJsonValue,
        },
      });
      await recalcularLiquidacion(liquidation.id);
      res.status(201).json({ message: `Retención judicial agregada: ${data.porcentaje}% del total de haberes` });
      return;
    }

    // FALTAS: aunque se elijan desde la columna de Descuentos, van del lado de
    // los HABERES como un haber NEGATIVO (estilo GNS). Así el "Total de Haberes"
    // sale NETO de faltas y sobre ese neto se calculan TODOS los aportes e IRPF.
    // Se detectan por la descripción (concepto FALTAS del catálogo).
    const esFalta = /\bfaltas?\b/i.test(data.descripcion);

    // HORAS TARDES (llegadas tarde): mismo tratamiento que las faltas (haber
    // negativo que netea la base de aportes), pero el valor de la unidad es la
    // HORA de trabajo: un jornal equivale a 8 hs → hora = jornal ÷ 8. Se carga
    // la CANTIDAD de horas y el monto sale solo.
    const esHorasTarde = /\bhoras?\s+tardes?\b|\bllegadas?\s+tardes?\b/i.test(data.descripcion);

    // DESCANSOS TRABAJADOS (haber): cada descanso trabajado equivale a UN DÍA
    // MÁS de trabajo — se carga la cantidad y el monto sale solo: cantidad ×
    // jornal (mensual: nominal/30 · jornalero: el jornal). Gravado.
    const esDescansoTrabajado = data.itemType === 'HABER' && /\bdescansos?\s+trabajados?\b/i.test(data.descripcion);

    // REINTEGRO DE GASTOS (grupo 9): haber NO GRAVADO que suma al total a
    // percibir pero queda fuera de la base de aportes, IRPF y fondos.
    const esReintegro = data.itemType === 'HABER' && /\breintegros?\b/i.test(data.descripcion);

    // VIÁTICOS: dos variantes — "Viáticos Gravados" integra la base de los
    // descuentos (aportes + IRPF); "Viáticos" a secas es NO gravado (suma al
    // líquido sin descuentos). Se detectan por la descripción.
    const esViatico = data.itemType === 'HABER' && /vi[aá]ticos?/i.test(data.descripcion);
    const esViaticoGravado = esViatico && /grav/i.test(data.descripcion);

    // CONCEPTOS DE EGRESO cargados A MANO (cuando no vienen del cálculo
    // automático de la liquidación final: migración de un cliente, o la licencia
    // no gozada del AÑO ANTERIOR que el cálculo del año en curso no incluye).
    // Mantienen EL MISMO tratamiento que en la final:
    //  · Licencia no gozada (del año o del año anterior) → EXENTA de aportes,
    //    GRAVADA por IRPF, se declara en la nómina bajo codBps 5.
    //  · Salario vacacional por egreso → EXENTO de aportes, GRAVADO IRPF (nómina 41).
    //  · Indemnización por despido (IPD) → EXENTA de aportes y de IRPF, no se declara.
    // El monto se carga a mano; el motor NO lo pisa (son partidas manuales).
    const esEgreso = data.itemType === 'HABER';
    const esLicPendiente = esEgreso && /licencia/i.test(data.descripcion) && /(a[nñ]o\s+anterior|anterior|pendiente)/i.test(data.descripcion);
    const esLicNoGozada = esEgreso && !esLicPendiente && /licencia.*no\s*gozad/i.test(data.descripcion);
    const esSalVacEgreso = esEgreso && /vacacional/i.test(data.descripcion);
    const esIndemnizacion = esEgreso && /indemnizaci[oó]n/i.test(data.descripcion);
    const esEgresoManual = esLicPendiente || esLicNoGozada || esSalVacEgreso || esIndemnizacion;

    // Importe del ítem. Para faltas u horas tardes con cantidad, se calcula
    // automáticamente: falta = un jornal (mensual: nominal/30 · jornalero: el
    // jornal) × cantidad; hora tarde = jornal ÷ 8 × cantidad.
    let centesimos: bigint;
    let descripcionFinal = data.descripcion;
    if (esFalta && data.cantidad !== undefined) {
      const jornalCent = await valorJornalFalta(liquidation.id);
      centesimos = BigInt(Math.round(Number(jornalCent) * data.cantidad));
      const jornalTxt = (Number(jornalCent) / 100).toFixed(2);
      descripcionFinal = `Faltas ${data.cantidad} x ${jornalTxt}`;
    } else if (esHorasTarde && data.cantidad !== undefined) {
      const horaCent = divRoundHalfUp(await valorJornalFalta(liquidation.id), 8n);
      centesimos = BigInt(Math.round(Number(horaCent) * data.cantidad));
      const horaTxt = (Number(horaCent) / 100).toFixed(2);
      descripcionFinal = `Horas Tardes ${data.cantidad} x ${horaTxt}`;
    } else if (esDescansoTrabajado && data.cantidad !== undefined) {
      const jornalCent = await valorJornalFalta(liquidation.id);
      centesimos = BigInt(Math.round(Number(jornalCent) * data.cantidad));
      const jornalTxt = (Number(jornalCent) / 100).toFixed(2);
      descripcionFinal = `Descansos Trabajados ${data.cantidad} x ${jornalTxt}`;
    } else if (data.monto !== undefined) {
      centesimos = BigInt(Math.round(data.monto * 100));
    } else {
      throw new AppError(400, 'Indicá el monto o la cantidad.');
    }

    // Un haber manual es gravado por defecto (entra al imponible). Si se marca
    // como no gravado, se etiqueta para excluirlo de la base de aportes.
    const noGravado = data.itemType === 'HABER' && data.gravado === false;
    const conceptoFinal = esFalta ? 'FALTAS'
      : esHorasTarde ? 'HORAS_TARDE'
      : esDescansoTrabajado ? 'DESCANSO_TRABAJADO'
      : esLicPendiente ? 'LICENCIA_PENDIENTE'
      : esLicNoGozada ? 'LICENCIA_NO_GOZADA'
      : esSalVacEgreso ? 'SALARIO_VACACIONAL'
      : esIndemnizacion ? 'INDEMNIZACION'
      : esReintegro ? 'REINTEGRO_GASTOS'
      : esViaticoGravado ? 'VIATICOS_GRAVADOS'
      : esViatico ? 'VIATICOS'
      : (noGravado ? 'AJUSTE_NO_GRAVADO' : 'AJUSTE');
    await prisma.payrollItem.create({
      data: {
        liquidationId: liquidation.id,
        employeeId: liquidation.employeeId,
        itemType: (esFalta || esHorasTarde) ? ItemType.HABER : data.itemType,
        concepto: conceptoFinal,
        descripcion: descripcionFinal,
        amount: (esFalta || esHorasTarde) ? -centesimos : centesimos, // faltas y horas tardes siempre restan
        // Marca las partidas de egreso cargadas a mano, para poder editarlas/
        // quitarlas sin confundirlas con las del cálculo automático de la final.
        ...(esEgresoManual ? { calculationDetail: { egresoManual: true } as unknown as Prisma.InputJsonValue } : {}),
      },
    });
    await recalcularLiquidacion(liquidation.id);
    res.status(201).json({ message: 'Concepto agregado' });
  } catch (err) { next(err); }
});

// DELETE /api/liquidation/:id/item/:itemId — quitar un concepto agregado manualmente
liquidationRouter.delete('/:id/item/:itemId', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const liquidation = await prisma.liquidation.findUnique({ where: { id: req.params.id } });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);
    if (liquidation.status !== LiquidationStatus.BORRADOR) {
      throw new AppError(409, 'Solo se pueden quitar conceptos en BORRADOR. Desconfirmá primero.');
    }
    const item = await prisma.payrollItem.findUnique({ where: { id: req.params.itemId } });
    if (!item || item.liquidationId !== liquidation.id) throw new NotFoundError('Concepto');
    // Solo los conceptos agregados a mano: ajustes (AJUSTE/AJUSTE_NO_GRAVADO) y
    // faltas (FALTAS). Los aportes legales se recalculan, no se borran.
    const detManual = item.calculationDetail as { egresoManual?: boolean } | null | undefined;
    const esManual = item.concepto.startsWith('AJUSTE')
      || item.concepto.startsWith('INC_IPD') // incidencias del IPD: editables/eliminables
      || detManual?.egresoManual === true
      || ['FALTAS', 'HORAS_TARDE', 'DESCANSO_TRABAJADO', 'REINTEGRO_GASTOS', 'PRIMA_ANTIGUEDAD', 'RETENCION_JUDICIAL', 'VIATICOS', 'VIATICOS_GRAVADOS'].includes(item.concepto);
    if (!esManual) {
      throw new AppError(409, 'Solo se pueden quitar los conceptos agregados manualmente');
    }
    await prisma.payrollItem.delete({ where: { id: item.id } });
    await recalcularLiquidacion(liquidation.id);
    res.json({ message: 'Concepto eliminado' });
  } catch (err) { next(err); }
});

// PATCH /api/liquidation/:id/item/:itemId — editar un concepto (descripción y/o monto) y recalcular
liquidationRouter.patch('/:id/item/:itemId', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const schema = z.object({
      descripcion: z.string().min(1).optional(),
      monto: z.number().nonnegative().optional(),
      // Para FALTAS / HORAS_TARDE / DESCANSO_TRABAJADO: al editar se puede cambiar
      // la CANTIDAD y el monto se recalcula solo (jornal × cantidad), igual que al
      // agregarla. También se puede fijar el monto a mano (override) con `monto`.
      cantidad: z.number().nonnegative().optional(),
      // Solo para la PRIMA POR ANTIGÜEDAD: el usuario fija el monto BASE y el
      // PORCENTAJE, y la prima se calcula sola (base × %).
      base: z.number().nonnegative().optional(),
      porcentaje: z.number().nonnegative().max(100).optional(),
    });
    const data = schema.parse(req.body);

    const liquidation = await prisma.liquidation.findUnique({ where: { id: req.params.id } });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);
    if (liquidation.status !== LiquidationStatus.BORRADOR) {
      throw new AppError(409, 'Solo se pueden editar conceptos en BORRADOR. Desconfirmá primero.');
    }
    const item = await prisma.payrollItem.findUnique({ where: { id: req.params.itemId } });
    if (!item || item.liquidationId !== liquidation.id) throw new NotFoundError('Concepto');

    // RETENCIÓN JUDICIAL editable: el usuario cambia el PORCENTAJE; la base es
    // siempre el TOTAL DE HABERES del mes (no se ingresa). Monto = % × total.
    if (item.concepto === 'RETENCION_JUDICIAL' && data.porcentaje !== undefined) {
      const rateBp = Math.round(data.porcentaje * 100);
      const haberItems = await prisma.payrollItem.findMany({
        where: { liquidationId: liquidation.id, itemType: ItemType.HABER },
        select: { amount: true },
      });
      const totalHaberes = haberItems.reduce((s, i) => s + i.amount, 0n);
      await prisma.payrollItem.update({
        where: { id: item.id },
        data: {
          descripcion: data.descripcion ?? `Retención Judicial (${data.porcentaje}%)`,
          baseCalculo: totalHaberes,
          rate: rateBp,
          amount: applyRate(totalHaberes, rateBp),
          calculationDetail: { retencionJudicial: true, rateBp } as unknown as Prisma.InputJsonValue,
        },
      });
      await recalcularLiquidacion(liquidation.id);
      res.json({ message: 'Concepto actualizado' });
      return;
    }

    // PRIMA POR ANTIGÜEDAD editable: el usuario carga el monto BASE y el % — la
    // prima = base × %. Se guarda baseCalculo y rate (bp) y se marca la línea
    // como manual (primaManual) para que el recálculo NO la vuelva a pisar con
    // el 10% por defecto.
    if (item.concepto === 'PRIMA_ANTIGUEDAD' && (data.base !== undefined || data.porcentaje !== undefined)) {
      const detActual = item.calculationDetail as { rateBp?: number } | null | undefined;
      const baseCent = data.base !== undefined
        ? BigInt(Math.round(data.base * 100))
        : (item.baseCalculo ?? 0n);
      const rateBp = data.porcentaje !== undefined
        ? Math.round(data.porcentaje * 100)
        : (detActual?.rateBp ?? item.rate ?? 0);
      await prisma.payrollItem.update({
        where: { id: item.id },
        data: {
          descripcion: data.descripcion ?? item.descripcion,
          baseCalculo: baseCent,
          rate: rateBp,
          amount: applyRate(baseCent, rateBp),
          calculationDetail: { primaManual: true, rateBp } as unknown as Prisma.InputJsonValue,
        },
      });
      await recalcularLiquidacion(liquidation.id);
      res.json({ message: 'Concepto actualizado' });
      return;
    }

    // FALTAS / HORAS TARDES / DESCANSOS TRABAJADOS: al editar se puede cambiar la
    // CANTIDAD y el monto se recalcula solo (jornal × cantidad), igual que al
    // agregarlos. El jornal sale del servidor (básico ÷ 30 · jornalero: el
    // jornal), así queda una única fuente de verdad.
    if (['FALTAS', 'HORAS_TARDE', 'DESCANSO_TRABAJADO'].includes(item.concepto) && data.cantidad !== undefined) {
      const jornalCent = await valorJornalFalta(liquidation.id);
      const esHora = item.concepto === 'HORAS_TARDE';
      const unitCent = esHora ? divRoundHalfUp(jornalCent, 8n) : jornalCent;
      const monto = BigInt(Math.round(Number(unitCent) * data.cantidad));
      const unitTxt = (Number(unitCent) / 100).toFixed(2);
      const descBase = item.concepto === 'FALTAS' ? `Faltas ${data.cantidad} x ${unitTxt}`
        : esHora ? `Horas Tardes ${data.cantidad} x ${unitTxt}`
        : `Descansos Trabajados ${data.cantidad} x ${unitTxt}`;
      // FALTAS y HORAS_TARDE restan (haber negativo); DESCANSO suma.
      const amount = (item.concepto === 'DESCANSO_TRABAJADO') ? monto : -monto;
      await prisma.payrollItem.update({
        where: { id: item.id },
        data: { descripcion: data.descripcion ?? descBase, amount },
      });
      await recalcularLiquidacion(liquidation.id);
      res.json({ message: 'Concepto actualizado' });
      return;
    }

    // AGUINALDO editable: el usuario puede fijar el importe del aguinaldo a mano
    // (override). Se marca la línea como MANUAL (aguinaldoManual) para que el
    // recálculo RESPETE ese importe y NO lo vuelva a derivar de las mensuales;
    // los descuentos se recomputan sobre el importe cargado.
    if (item.concepto === 'AGUINALDO' && data.monto !== undefined) {
      const centesimos = BigInt(Math.round(data.monto * 100));
      const detActual = (item.calculationDetail && typeof item.calculationDetail === 'object') ? item.calculationDetail as Record<string, unknown> : {};
      await prisma.payrollItem.update({
        where: { id: item.id },
        data: {
          descripcion: data.descripcion ?? item.descripcion,
          amount: centesimos,
          baseCalculo: centesimos,
          calculationDetail: { ...detActual, aguinaldoManual: true } as unknown as Prisma.InputJsonValue,
        },
      });
      await recalcularLiquidacion(liquidation.id);
      res.json({ message: 'Importe del aguinaldo actualizado (manual); descuentos recalculados.' });
      return;
    }

    // Al editar el monto, la falta se mantiene como haber negativo.
    let nuevoMonto: bigint | undefined;
    if (data.monto !== undefined) {
      const centesimos = BigInt(Math.round(data.monto * 100));
      nuevoMonto = (item.concepto === 'FALTAS' || item.concepto === 'HORAS_TARDE') ? -(centesimos < 0n ? -centesimos : centesimos) : centesimos;
    }

    await prisma.payrollItem.update({
      where: { id: item.id },
      data: {
        descripcion: data.descripcion ?? undefined,
        amount: nuevoMonto,
      },
    });
    await recalcularLiquidacion(liquidation.id);
    res.json({ message: 'Concepto actualizado' });
  } catch (err) { next(err); }
});

// POST /api/liquidation/:id/recalcular — recomputa los aportes sobre la base
// gravada actual (incluye conceptos manuales gravados). Disparo manual.
liquidationRouter.post('/:id/recalcular', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const liquidation = await prisma.liquidation.findUnique({ where: { id: req.params.id } });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);
    if (liquidation.status !== LiquidationStatus.BORRADOR) {
      throw new AppError(409, 'Solo se puede recalcular en BORRADOR. Desconfirmá primero.');
    }
    if (liquidation.type === LiquidationType.LIQUIDACION_FINAL) {
      // Recalcular una FINAL la REGENERA detectando la causal (despido/renuncia/
      // término) del contrato del egreso y rearmando las partidas que correspondan:
      // completa lo que falte (indemnización, incidencias del IPD, etc.) SIN
      // reliquidar los días ya cargados (año en curso y anterior) ni perder los
      // conceptos manuales (los preserva calcularLiquidacionFinal).
      const full = await prisma.liquidation.findUnique({ where: { id: req.params.id }, include: { period: true } });
      const snap = full?.parametersSnapshot as { fechaEgreso?: string } | null;
      let fechaEgreso = snap?.fechaEgreso ? new Date(snap.fechaEgreso) : null;
      if (!fechaEgreso) {
        const contratoBaja = await prisma.contrato.findFirst({
          where: { employeeId: liquidation.employeeId, companyId: full?.period?.companyId ?? undefined, fechaFin: { not: null } },
          orderBy: { fechaFin: 'desc' },
        });
        fechaEgreso = contratoBaja?.fechaFin ?? null;
      }
      if (fechaEgreso) {
        await calcularLiquidacionFinal(
          liquidation.employeeId, liquidation.periodId, fechaEgreso, req.user!.userId,
          full?.period?.companyId ?? undefined,
        );
      } else {
        await recalcularLiquidacion(req.params.id);
      }
    } else {
      await recalcularLiquidacion(req.params.id);
    }
    // Recalcular el titular del mes: si cambió la materia gravada de un
    // trabajador, su ficto (mayor sueldo) puede haberse movido.
    const periodRec = await prisma.payrollPeriod.findUnique({ where: { id: liquidation.periodId }, select: { companyId: true } });
    if (periodRec) await recalcularTitularDelPeriodo(periodRec.companyId, liquidation.year, liquidation.month, req.user!.userId);
    res.json({ message: 'Liquidación recalculada' });
  } catch (err) { next(err); }
});

// POST /api/liquidation/:id/adjustment
liquidationRouter.post('/:id/adjustment', authenticate, requireRole(UserRole.ADMIN, UserRole.OPERATOR), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const schema = z.object({
      concepto: z.string().min(1),
      descripcion: z.string().min(1),
      amount: z.string().transform((v) => BigInt(v)),
      itemType: z.enum(['HABER', 'DESCUENTO_OBRERO', 'APORTE_PATRONAL', 'INFORMATIVO']),
      reason: z.string().min(10, 'Debe especificar el motivo del ajuste (mínimo 10 caracteres)'),
    });
    const data = schema.parse(req.body);

    const liquidation = await prisma.liquidation.findUnique({ where: { id: req.params.id } });
    if (!liquidation) throw new NotFoundError('Liquidación');
    await assertLiquidationAccess(req, req.params.id);
    if (liquidation.status === LiquidationStatus.ANULADO) {
      throw new AppError(409, 'No se pueden agregar ajustes a una liquidación anulada');
    }

    const adjustment = await prisma.payrollAdjustment.create({
      data: {
        liquidationId: req.params.id,
        employeeId: liquidation.employeeId,
        ...data,
        createdBy: req.user!.userId,
      },
    });
    res.status(201).json({
      ...adjustment,
      amount: adjustment.amount.toString(),
    });
  } catch (err) { next(err); }
});

// GET /api/liquidation/period/:periodId  (incluye datos de la persona)
liquidationRouter.get('/period/:periodId', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const liquidations = await prisma.liquidation.findMany({
      where: {
        periodId: req.params.periodId,
      },
      include: {
        employee: { select: { id: true, ci: true, nombre: true, apellido: true } },
        items: { where: { itemType: { in: ['HABER', 'DESCUENTO_OBRERO'] } } },
      },
      orderBy: [{ employeeId: 'asc' }, { type: 'asc' }],
    });
    res.json(liquidations.map((l) => ({
      ...l,
      totalHaberes: l.totalHaberes.toString(),
      totalDescuentos: l.totalDescuentos.toString(),
      totalPatronal: l.totalPatronal.toString(),
      liquidoPercibir: l.liquidoPercibir.toString(),
      items: l.items.map((i) => ({
        ...i,
        baseCalculo: i.baseCalculo?.toString() ?? null,
        amount: i.amount.toString(),
      })),
    })));
  } catch (err) { next(err); }
});
