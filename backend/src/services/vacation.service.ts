/**
 * SERVICIO DE LICENCIA Y SALARIO VACACIONAL
 */

import { LiquidationType, LiquidationStatus, ItemType, Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';
import { multiplyFraction, maxBigInt } from '../utils/money';
import { calcularAportesObreros, calcularAportesPatronales, fonasaCargasDeSeguroSalud } from './bps.service';
import { calcularIrpfMensual } from './irpf.service';
import { parametersService } from './parameters.service';
import {
  diasLicenciaCorrespondientes,
  diasLicenciaGenerados,
  diasComputablesFictoMensual,
  calcularAntiguedad,
  calcularAntiguedadMeses,
} from '../utils/date';
import { resolverContratoVigente, resolverContratoEgreso, datosLaboralesEfectivos } from './contract.service';
import { recalcularIrpfMensual } from './irpfMensual.service';
import { AppError } from '../middleware/errorHandler';

// Conceptos HABER que NO integran el concepto 1 (monto imponible): no gravados y
// partidas exentas del laudo de construcción (codBps 5). El resto de los haberes
// (básico, prima, horas extra, presentismos gravados, faltas negativas…) sí.
const NO_IMPONIBLE = new Set([
  'SALARIO_VACACIONAL', 'AJUSTE_NO_GRAVADO', 'REINTEGRO_GASTOS', 'VIATICOS',
  'MEDIAS_HORAS', 'DESGASTE_ROPA', 'GASTOS_TRANSPORTE', 'DESGASTE_HERRAMIENTAS',
]);

// Días de licencia efectivamente TOMADOS en el año = suma de los días del
// SALARIO VACACIONAL (liquidación tipo LICENCIA) CONFIRMADO. Un borrador o una
// liquidación borrada NO cuentan: los días quedan disponibles de nuevo. Se
// deriva siempre de las liquidaciones (no de un contador que se desincroniza).
export async function diasVacacionalesTomados(employeeId: string, year: number): Promise<number> {
  const liqs = await prisma.liquidation.findMany({
    where: { employeeId, year, type: LiquidationType.LICENCIA, status: LiquidationStatus.CONFIRMADO },
    select: { diasHabiles: true },
  });
  return liqs.reduce((s, l) => s + (l.diasHabiles ?? 0), 0);
}

function imponibleDeLiquidacion(items: { itemType: ItemType; concepto: string; amount: bigint }[]): bigint {
  return items
    .filter((i) => i.itemType === ItemType.HABER && !NO_IMPONIBLE.has(i.concepto))
    .reduce((s, i) => s + i.amount, 0n);
}

// Base imponible del SALARIO VACACIONAL: PROMEDIO del concepto 1 (monto imponible
// mensual) de las ÚLTIMAS 6 mensualidades anteriores al período. Ese imponible
// incluye la prima por antigüedad y demás partidas gravadas, por eso no coincide
// con el solo básico. Si no hay historia (cliente recién migrado, sin
// mensualidades en el sistema), cae al sueldo básico del contrato.
async function baseVacacionalPromedio(
  employeeId: string, year: number, month: number, companyId: string | undefined, basicoFallback: bigint,
): Promise<{ base: bigint; meses: number }> {
  const mensuales = await prisma.liquidation.findMany({
    where: {
      employeeId,
      type: LiquidationType.MENSUAL,
      status: { not: LiquidationStatus.ANULADO },
      ...(companyId ? { period: { is: { companyId } } } : {}),
      OR: [{ year: { lt: year } }, { year, month: { lt: month } }],
    },
    include: { items: { select: { itemType: true, concepto: true, amount: true } } },
    orderBy: [{ year: 'desc' }, { month: 'desc' }],
    take: 6,
  });
  const imponibles = mensuales.map((l) => imponibleDeLiquidacion(l.items)).filter((v) => v > 0n);
  if (imponibles.length === 0) return { base: basicoFallback, meses: 0 };
  const suma = imponibles.reduce((s, v) => s + v, 0n);
  return { base: suma / BigInt(imponibles.length), meses: imponibles.length };
}

export interface LicenciaInput {
  employeeId: string;
  periodId: string;
  year: number;
  month: number;
  diasHabilesTomar: number;
  anticipar?: boolean; // permite tomar más días que los disponibles (anticipo)
}

// Días de licencia que le CORRESPONDEN al empleado en un año y cuántos tiene
// DISPONIBLES (corresponden − tomados). Sirve para prellenar los "días a gozar"
// del salario vacacional (editable: si no se toma toda la licencia, se baja).
export async function vacacionalesDisponibles(
  employeeId: string, year: number, month = 12, companyId?: string,
): Promise<{
  diasCorresponden: number; diasTomados: number; diasDisponibles: number;
  diasAnioAnterior: number; jornalNominal: string; jornalLiquido: string;
}> {
  const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
  if (!employee) throw new AppError(404, 'Empleado no encontrado');
  const asOfDate = new Date(year, month - 1, 1);
  const correspondenAntiguedad = diasLicenciaCorrespondientes(calcularAntiguedad(employee.fechaIngreso, asOfDate));
  const accrual = await prisma.vacationAccrual.findUnique({
    where: { employeeId_year: { employeeId, year } },
  });
  const diasCorresponden = accrual?.diasCorresponden ?? correspondenAntiguedad;
  // Solo cuentan los días del salario vacacional CONFIRMADO (borradores/borrados no).
  const diasTomados = await diasVacacionalesTomados(employeeId, year);
  // Saldo PENDIENTE del año anterior (para prellenar la licencia no gozada del
  // año anterior en la liquidación final). Si no hay registro, 0.
  const accrualPrev = await prisma.vacationAccrual.findUnique({
    where: { employeeId_year: { employeeId, year: year - 1 } },
  });
  const diasAnioAnterior = Math.max(0, accrualPrev?.diasPendientes ?? 0);

  // Jornal del día (nominal y líquido) con el MISMO criterio que el salario
  // vacacional: base = sueldo básico del contrato vigente; jornal = base/30;
  // líquido = (base − aportes personales)/30. Sirve para mostrar en vivo
  // "días × jornal = total" y de ahí el salario vacacional.
  const cId = companyId ?? employee.companyId ?? undefined;
  const bseRate = cId
    ? (await prisma.company.findUnique({ where: { id: cId }, select: { bseRate: true } }))?.bseRate ?? 0
    : 0;
  const params = await parametersService.getPayrollParameters(asOfDate);
  const contrato = await resolverContratoVigente(employeeId, asOfDate, cId);
  const labor = datosLaboralesEfectivos(employee, contrato);
  const basico = labor.salaryType === 'MENSUAL' ? labor.salarioNominal : (labor.jornal ?? 0n) * 30n;
  // Base del vacacional = promedio del concepto 1 de las últimas 6 mensualidades.
  const { base: baseLicencia } = await baseVacacionalPromedio(employeeId, year, month, cId, basico);
  const aportes = calcularAportesObreros({
    salarioNominal: baseLicencia,
    hijosACargo: employee.hijosACargo,
    conyugeACargo: employee.conyugeACargo,
    params,
    bseRateEmpresa: bseRate,
  });
  const jornalNominal = multiplyFraction(baseLicencia, 1, 30);
  const jornalLiquido = multiplyFraction(maxBigInt(0n, baseLicencia - aportes.total), 1, 30);

  return {
    diasCorresponden, diasTomados, diasDisponibles: Math.max(0, diasCorresponden - diasTomados),
    diasAnioAnterior,
    jornalNominal: jornalNominal.toString(), jornalLiquido: jornalLiquido.toString(),
  };
}

export async function calcularLiquidacionLicencia(input: LicenciaInput) {
  const asOfDate = new Date(input.year, input.month - 1, 1);
  const params = await parametersService.getPayrollParameters(asOfDate);

  const employee = await prisma.employee.findUnique({
    where: { id: input.employeeId },
    include: { company: true },
  });
  if (!employee) throw new AppError(404, 'Empleado no encontrado');
  const bseRate = employee.company?.bseRate ?? 0;

  const antiguedad = calcularAntiguedad(employee.fechaIngreso, asOfDate);
  const diasCorresponden = diasLicenciaCorrespondientes(antiguedad);

  const accrual = await prisma.vacationAccrual.findUnique({
    where: { employeeId_year: { employeeId: input.employeeId, year: input.year } },
  });
  // Solo cuentan los días de un salario vacacional CONFIRMADO (excluye el
  // borrador que se está por (re)generar y las liquidaciones borradas).
  const diasTomadosConfirmados = await diasVacacionalesTomados(input.employeeId, input.year);
  const diasDisponibles = (accrual?.diasCorresponden ?? diasCorresponden) - diasTomadosConfirmados;

  // Sin saldo suficiente se bloquea, salvo que se pida explícitamente como
  // anticipo (el saldo puede quedar negativo, igual que en el calendario).
  if (input.diasHabilesTomar > diasDisponibles && !input.anticipar) {
    throw new AppError(400, `Días insuficientes. Disponibles: ${diasDisponibles}, solicitados: ${input.diasHabilesTomar}. Marcá "anticipar" para tomarlos igual.`);
  }

  // Base de licencia = SUELDO BÁSICO mensual (el jornal nominal es básico/30).
  // Mensual: el nominal del contrato vigente. Jornalero: jornal × 30. Es la misma
  // base que usa la licencia gozada en la mensualidad, para que el líquido de
  // ambos conceptos coincida.
  const period = await prisma.payrollPeriod.findUnique({
    where: { id: input.periodId }, select: { companyId: true },
  });
  const contrato = await resolverContratoVigente(input.employeeId, asOfDate, period?.companyId);
  const labor = datosLaboralesEfectivos(employee, contrato);
  const basico = labor.salaryType === 'MENSUAL'
    ? labor.salarioNominal
    : (labor.jornal ?? 0n) * 30n;
  // Base del vacacional = PROMEDIO del concepto 1 (imponible) de las últimas 6
  // mensualidades (incluye prima y demás partidas gravadas). Sin historia → básico.
  const { base: baseLicencia, meses: mesesPromedio } = await baseVacacionalPromedio(
    input.employeeId, input.year, input.month, period?.companyId, basico,
  );

  // El salario vacacional se paga con el JORNAL LÍQUIDO (imponible del día menos
  // los aportes personales de seguridad social), EXENTO de aportes (Ley 16.101).
  // GNS lo emite en una liquidación aparte, 100% líquido: la licencia gozada (con
  // sus aportes) va en la mensualidad, desglosada en días de jornal + licencia.
  const jornalBruto = multiplyFraction(baseLicencia, 1, 30);
  const aportesMes = calcularAportesObreros({
    salarioNominal: baseLicencia,
    hijosACargo: employee.hijosACargo,
    conyugeACargo: employee.conyugeACargo,
    params,
    bseRateEmpresa: bseRate,
  });
  const jornalLiquido = multiplyFraction(maxBigInt(0n, baseLicencia - aportesMes.total), 1, 30);
  // Días pueden ser fraccionados (ej. 8,33): se multiplica el jornal líquido por
  // la cantidad de días y se redondea al centésimo.
  const salarioVacacional = BigInt(Math.round(Number(jornalLiquido) * input.diasHabilesTomar));
  const jornalLiquidoTxt = (Number(jornalLiquido) / 100).toFixed(2);

  const totalBruto = salarioVacacional;
  const totalDescuentos = 0n;             // exento: sin descuentos
  const totalPatronal = 0n;               // exento de aportes patronales
  const liquidoPercibir = salarioVacacional;

  const liquidacion = await prisma.liquidation.upsert({
    where: {
      periodId_employeeId_type: {
        periodId: input.periodId,
        employeeId: input.employeeId,
        type: LiquidationType.LICENCIA,
      },
    },
    create: {
      periodId: input.periodId,
      employeeId: input.employeeId,
      type: LiquidationType.LICENCIA,
      status: LiquidationStatus.BORRADOR,
      year: input.year,
      month: input.month,
      diasTrabajados: input.diasHabilesTomar,
      diasHabiles: input.diasHabilesTomar,
      totalHaberes: totalBruto,
      totalDescuentos,
      totalPatronal,
      liquidoPercibir,
      parametersSnapshot: { bpc: params.bpc.toString() },
    },
    update: {
      status: LiquidationStatus.BORRADOR,
      diasTrabajados: input.diasHabilesTomar,
      diasHabiles: input.diasHabilesTomar,
      totalHaberes: totalBruto,
      totalDescuentos,
      totalPatronal,
      liquidoPercibir,
    },
  });

  await prisma.payrollItem.deleteMany({ where: { liquidationId: liquidacion.id } });
  await prisma.payrollItem.create({
    data: {
      liquidationId: liquidacion.id,
      employeeId: input.employeeId,
      itemType: ItemType.HABER,
      concepto: 'SALARIO_VACACIONAL',
      descripcion: `Salario Vacacional ${input.diasHabilesTomar} x ${jornalLiquidoTxt}`,
      baseCalculo: jornalBruto,
      rate: null,
      amount: salarioVacacional,
      calculationDetail: {
        baseLicencia: baseLicencia.toString(),
        jornalBruto: jornalBruto.toString(),
        jornalLiquido: jornalLiquido.toString(),
        aportesMes: aportesMes.total.toString(),
        diasHabiles: input.diasHabilesTomar,
        mesesPromedio: mesesPromedio,
        formula: mesesPromedio > 0
          ? `promedio concepto 1 de ${mesesPromedio} mes(es); (promedio - aportes_seg_social) / 30 * dias · exento`
          : '(basico - aportes_seg_social) / 30 * dias · exento (sin historia para promediar)',
      } as unknown as Prisma.InputJsonValue,
    },
  });

  // El saldo (diasTomados) NO se incrementa al generar: se DERIVA de los salarios
  // vacacionales CONFIRMADOS. El que se acaba de generar es borrador → todavía no
  // cuenta. Se guarda el estado consistente para la ficha/reportes.
  const tomadosAhora = await diasVacacionalesTomados(input.employeeId, input.year);
  await prisma.vacationAccrual.upsert({
    where: { employeeId_year: { employeeId: input.employeeId, year: input.year } },
    create: {
      employeeId: input.employeeId,
      year: input.year,
      diasCorresponden: diasCorresponden,
      diasTomados: tomadosAhora,
      diasPendientes: diasCorresponden - tomadosAhora,
    },
    update: {
      diasTomados: tomadosAhora,
      diasPendientes: (accrual?.diasCorresponden ?? diasCorresponden) - tomadosAhora,
    },
  });

  // IRPF por TRABAJADOR y MES: el salario vacacional integra la base de IRPF.
  await recalcularIrpfMensual(input.employeeId, input.year, input.month, period?.companyId);

  return {
    liquidacionId: liquidacion.id,
    salarioVacacional,
    totalBruto,
    totalDescuentos,
    liquidoPercibir,
    diasCorresponden,
    diasDisponibles,
    diasTomados: tomadosAhora,
  };
}

export async function calcularLiquidacionFinal(
  employeeId: string,
  periodId: string,
  fechaEgreso: Date,
  userId?: string,
  companyIdParam?: string,
  diasLicenciaOverride?: number, // días de licencia a pagar (edita el automático)
  diasAnioAnteriorOverride?: number, // días de licencia del AÑO ANTERIOR no gozados
) {
  const params = await parametersService.getPayrollParameters(fechaEgreso);

  const employee = await prisma.employee.findUnique({
    where: { id: employeeId },
    include: { company: true },
  });
  if (!employee) throw new AppError(404, 'Empleado no encontrado');
  const companyId = companyIdParam ?? employee.companyId;
  if (!companyId) throw new AppError(400, 'La persona no tiene empresa asociada para la liquidación final');
  // Empresa y contrato vigente a la fecha de egreso: la base se toma del CONTRATO
  // de esa empresa (no del dato global), para que sea correcto en multiempresa.
  const company = companyId === employee.companyId
    ? employee.company
    : await prisma.company.findUnique({ where: { id: companyId } });
  const bseRate = company?.bseRate ?? 0;
  // Contrato del egreso: INCLUYE el contrato inactivo (la baja lo deja inactivo),
  // para no perder la causal de despido ni el sueldo base al REGENERAR la final.
  const contrato = await resolverContratoEgreso(employeeId, fechaEgreso, companyId);
  const salarioBase = contrato?.salarioNominal ?? employee.salarioNominal;

  const year = fechaEgreso.getFullYear();
  const month = fechaEgreso.getMonth() + 1;

  // Final YA existente (si se está REGENERANDO): se leen los días ya cargados
  // (licencia del año en curso y del año anterior) para NO reliquidarlos. Solo se
  // recalculan desde cero en la PRIMera generación o si vienen overrides.
  const finalPrevio = await prisma.liquidation.findFirst({
    where: {
      employeeId, type: LiquidationType.LIQUIDACION_FINAL, year, month,
      ...(companyId ? { period: { is: { companyId } } } : {}),
    },
    include: { items: { select: { concepto: true, calculationDetail: true } } },
  });
  const diasPrevEgreso = (finalPrevio?.items.find((i) =>
    (i.concepto === 'LICENCIA_NO_GOZADA' || i.concepto === 'SALARIO_VACACIONAL')
    && (i.calculationDetail as { diasNoGozadas?: number } | null)?.diasNoGozadas != null,
  )?.calculationDetail as { diasNoGozadas?: number } | null)?.diasNoGozadas;
  const diasPrevAnioAnt = (finalPrevio?.items.find((i) =>
    i.concepto === 'LICENCIA_PENDIENTE'
    && (i.calculationDetail as { diasAnioAnterior?: number } | null)?.diasAnioAnterior != null,
  )?.calculationDetail as { diasAnioAnterior?: number } | null)?.diasAnioAnterior;

  // Jornal nominal (básico / 30): base de la licencia no gozada y del salario
  // vacacional por egreso (ambos EXENTOS en la liquidación final).
  const jornalNominal = multiplyFraction(salarioBase, 1, 30);
  const jornalTxt = (Number(jornalNominal) / 100).toFixed(2);

  // Causal de egreso (Tabla 9): solo el DESPIDO (2) genera indemnización (IPD).
  // En Uruguay NO aplica preaviso (no existe esa partida). El retiro voluntario,
  // término de contrato, etc. no llevan IPD.
  const causal = contrato?.causalEgresoCod ?? null;
  const generaIndemnizacion = causal === 2;

  const antiguedadMeses = calcularAntiguedadMeses(employee.fechaIngreso, fechaEgreso);
  const antiguedadAnios = Math.floor(antiguedadMeses / 12);

  // IPD = 1 mensualidad por cada AÑO o FRACCIÓN de antigüedad (desde la fecha de
  // ingreso), con MÍNIMO 1 (si tiene menos de un año, se computa 1 año igual) y
  // tope 6 (art. 10 Ley 10.489). Rosell: 1 año + fracción → 2 (validado vs GNS).
  const mesesPorAntiguedad = Math.max(1, antiguedadAnios + ((antiguedadMeses % 12) > 0 ? 1 : 0));
  const mesesIndemnizacion = generaIndemnizacion ? Math.min(mesesPorAntiguedad, 6) : 0;
  const indemnizacion = salarioBase * BigInt(mesesIndemnizacion);

  // Días de licencia NO GOZADA: días GENERADOS en el año del egreso menos los ya
  // tomados. La generación sigue el criterio uruguayo según el tipo de trabajador:
  //  - MENSUAL:   días computables (ficto 30/mes) × días de licencia/año / 360.
  //  - JORNALERO: días computables (jornales del año) × 0,066.
  const diasLicenciaAnuales = diasLicenciaCorrespondientes(antiguedadAnios);
  const inicioAnio = new Date(year, 0, 1);
  const desdeLic = employee.fechaIngreso > inicioAnio ? employee.fechaIngreso : inicioAnio;
  const diasTrabajadosAnio = Math.max(0, Math.round((fechaEgreso.getTime() - desdeLic.getTime()) / 86400000));
  const salaryTypeEgreso = contrato?.salaryType ?? employee.salaryType;

  // Días EFECTIVAMENTE TRABAJADOS en el año (de todas las mensuales), netos de
  // faltas: es la base para generar la licencia. Se restan faltas/horas tarde
  // (valor de una falta = jornal nominal = básico/30 · jornalero = jornal).
  const liqsAnio = await prisma.liquidation.findMany({
    where: { employeeId, year, type: LiquidationType.MENSUAL, status: { in: [LiquidationStatus.BORRADOR, LiquidationStatus.CONFIRMADO] } },
    select: { diasTrabajados: true, items: { where: { concepto: { in: ['FALTAS', 'HORAS_TARDE'] } }, select: { amount: true } } },
  });
  const valorFalta = Number(jornalNominal);
  let faltasDias = 0;
  for (const l of liqsAnio) for (const it of l.items) faltasDias += valorFalta > 0 ? Math.abs(Number(it.amount)) / valorFalta : 0;
  const diasComputablesBrutos = salaryTypeEgreso === 'JORNALERO'
    ? liqsAnio.reduce((s, l) => s + (l.diasTrabajados || 0), 0)   // jornales del año
    : diasComputablesFictoMensual(desdeLic, fechaEgreso);          // días del período (ficto 30/mes)
  const diasComputables = Math.max(0, diasComputablesBrutos - faltasDias);
  const diasGenerados = diasLicenciaGenerados(salaryTypeEgreso, diasComputables, diasLicenciaAnuales);
  // Días ya tomados = salarios vacacionales CONFIRMADOS del año (no borradores).
  const diasTomados = await diasVacacionalesTomados(employeeId, year);
  // No se redondea durante el cálculo; el resultado final en días se TRUNCA a 2
  // decimales (criterio GNS: 2,3888 → 2,38), y esos días se multiplican por el jornal.
  const trunc2 = (n: number) => Math.floor(n * 100) / 100;
  // Días a pagar: override explícito → los días YA cargados en la final (no
  // reliquidar al regenerar) → cálculo automático (generados − tomados).
  const diasNoGozadas = diasLicenciaOverride != null
    ? Math.max(0, trunc2(diasLicenciaOverride))
    : (diasPrevEgreso != null
      ? Math.max(0, trunc2(diasPrevEgreso))
      : Math.max(0, trunc2(diasGenerados - diasTomados)));
  const diasNoGozadasTxt = diasNoGozadas.toFixed(2);
  const licenciaNoGozada = BigInt(Math.round(Number(jornalNominal) * diasNoGozadas));

  const salarioVacacionalEgreso = licenciaNoGozada; // por egreso: mismo importe, exento

  // Jornal LÍQUIDO del salario vacacional (criterio GNS): promedio del concepto 1
  // de las últimas 6 mensualidades (o básico) menos los aportes personales, /30.
  // Se usa SOLO para la incidencia del IPD en S.V. (GNS: 3,33 x 1.055,11); no
  // cambia el cálculo del salario vacacional por egreso.
  const cargasVac = fonasaCargasDeSeguroSalud(contrato?.seguroSalud);
  const { base: baseVac } = await baseVacacionalPromedio(employeeId, year, month, companyId, salarioBase);
  const aportesVac = calcularAportesObreros({
    salarioNominal: baseVac,
    hijosACargo: cargasVac ? (cargasVac.hijos ? 1 : 0) : employee.hijosACargo,
    conyugeACargo: cargasVac ? cargasVac.conyuge : employee.conyugeACargo,
    params, bseRateEmpresa: bseRate,
  });
  const jornalLiquidoSV = multiplyFraction(maxBigInt(0n, baseVac - aportesVac.total), 1, 30);
  const jornalLiquidoSVTxt = (Number(jornalLiquidoSV) / 100).toFixed(2);

  // LICENCIA DEL AÑO ANTERIOR no gozada (saldo arrastrado): se paga en la final
  // como licencia no gozada + salario vacacional del año anterior. Los días se
  // toman del override (campo editable en la pantalla) o, si no viene, del saldo
  // PENDIENTE del año previo que lleva el sistema (VacationAccrual). Se liquidan
  // con el jornal ACTUAL (criterio acordado). Gravados IRPF, exentos de aportes.
  const accrualPrev = await prisma.vacationAccrual.findUnique({
    where: { employeeId_year: { employeeId, year: year - 1 } },
  });
  // Override explícito → días ya cargados (no reliquidar) → saldo pendiente del año previo.
  const diasAnioAnterior = Math.max(0, trunc2(
    diasAnioAnteriorOverride ?? diasPrevAnioAnt ?? accrualPrev?.diasPendientes ?? 0,
  ));
  const diasAnioAnteriorTxt = diasAnioAnterior.toFixed(2);
  const licAnioAnterior = BigInt(Math.round(Number(jornalNominal) * diasAnioAnterior));
  const svAnioAnterior = BigInt(Math.round(Number(jornalLiquidoSV) * diasAnioAnterior));

  // INCIDENCIAS DEL IPD (criterio GNS, recibo Rosell): la indemnización, al
  // representar `mesesIndemnizacion` meses de sueldo, genera a su vez aguinaldo,
  // licencia y salario vacacional proporcionales. Van EXENTAS de aportes y de
  // IRPF (integran el complejo indemnizatorio). Solo si hay indemnización (despido).
  //  · Aguinaldo s/IPD = meses × (sueldo / 12)
  //  · Licencia s/IPD  = (días licencia/año × meses / 12) × jornal nominal
  //  · S. Vac. s/IPD   = mismos días × jornal LÍQUIDO del vacacional
  const incIpdAguinaldo = mesesIndemnizacion > 0
    ? BigInt(Math.round((Number(salarioBase) * mesesIndemnizacion) / 12)) : 0n;
  const incIpdAguinaldoUnitTxt = (Number(salarioBase) / 12 / 100).toFixed(2);
  const diasIncidenciaIpd = mesesIndemnizacion > 0
    ? trunc2((diasLicenciaAnuales * mesesIndemnizacion) / 12) : 0;
  const diasIncidenciaIpdTxt = diasIncidenciaIpd.toFixed(2);
  const incIpdLicencia = BigInt(Math.round(Number(jornalNominal) * diasIncidenciaIpd));
  const incIpdSV = BigInt(Math.round(Number(jornalLiquidoSV) * diasIncidenciaIpd));

  // Aguinaldo por egreso: 1/12 de los haberes de las mensuales del semestre EN
  // CURSO (aún no aguinaldado) hasta el mes de egreso. El aguinaldo del semestre
  // ya cerrado se pagó en su mes (junio/diciembre) y no se vuelve a incluir.
  const mesesAg: { year: number; month: number }[] = [];
  if (month >= 6 && month <= 11) {
    for (let m = 6; m <= month; m++) mesesAg.push({ year, month: m });
  } else if (month === 12) {
    mesesAg.push({ year, month: 12 });
  } else {
    mesesAg.push({ year: year - 1, month: 12 });
    for (let m = 1; m <= month; m++) mesesAg.push({ year, month: m });
  }
  const liqsSemestre = await prisma.liquidation.findMany({
    where: {
      employeeId, type: LiquidationType.MENSUAL,
      status: { in: [LiquidationStatus.BORRADOR, LiquidationStatus.CONFIRMADO] },
      OR: mesesAg,
    },
    select: { totalHaberes: true },
  });
  let haberesSemestre = liqsSemestre.reduce((s, l) => s + l.totalHaberes, 0n);
  // Respaldo: si NO hay mensuales del semestre en el sistema (p. ej. la baja se
  // procesa sin haber liquidado cada mes), se estima el aguinaldo por egreso con
  // el SUELDO DEL CONTRATO proporcional a los meses del semestre en curso que la
  // persona efectivamente trabajó (desde su ingreso). Así la partida GRAVADA —y
  // por lo tanto los descuentos— igual se calcula. Con mensuales cargadas se usa
  // el importe real (criterio validado), sin tocar ese caso.
  if (haberesSemestre === 0n) {
    const ingresoY = employee.fechaIngreso.getFullYear();
    const ingresoM = employee.fechaIngreso.getMonth() + 1;
    const mesesConSalario = mesesAg.filter(
      (mm) => mm.year > ingresoY || (mm.year === ingresoY && mm.month >= ingresoM),
    ).length;
    haberesSemestre = salarioBase * BigInt(mesesConSalario);
  }
  const aguinaldoEgreso = multiplyFraction(haberesSemestre, 1, 12);

  const totalBruto = indemnizacion + aguinaldoEgreso
    + licenciaNoGozada + salarioVacacionalEgreso
    + incIpdAguinaldo + incIpdLicencia + incIpdSV
    + licAnioAnterior + svAnioAnterior;

  // Solo el aguinaldo integra la base de aportes/IRPF. La indemnización, la
  // licencia no gozada, el salario vacacional y las incidencias del IPD van EXENTOS.
  const baseBpsIrpf = aguinaldoEgreso;

  // FONASA adicional según el seguro de salud del contrato (respaldo: empleado).
  const cargasFonasa = fonasaCargasDeSeguroSalud(contrato?.seguroSalud);
  const fonasaHijos = cargasFonasa ? (cargasFonasa.hijos ? 1 : 0) : employee.hijosACargo;
  const fonasaConyuge = cargasFonasa ? cargasFonasa.conyuge : employee.conyugeACargo;

  const aportesObreros = calcularAportesObreros({
    salarioNominal: baseBpsIrpf,
    hijosACargo: fonasaHijos,
    conyugeACargo: fonasaConyuge,
    params,
    bseRateEmpresa: bseRate,
    topeJubilatorioMedio: true, // la base gravada de la final es aguinaldo → tope/2
  });
  const aportesPatronales = calcularAportesPatronales({
    salarioNominal: baseBpsIrpf,
    hijosACargo: fonasaHijos,
    conyugeACargo: fonasaConyuge,
    params,
    bseRateEmpresa: bseRate,
  });

  const irpfResult = calcularIrpfMensual({
    salarioNominal: baseBpsIrpf,
    fonasaMensual: aportesObreros.fonasaTotal,
    bpsMensual: aportesObreros.jubilatorio,
    hijosACargo: employee.hijosACargo,
    hijosDiscapacitados: employee.hijosDiscapacitados,
    conyugeACargo: employee.conyugeACargo,
    params,
  });

  const totalDescuentos = aportesObreros.total + irpfResult.retencionMensual;
  const liquidoPercibir = maxBigInt(0n, totalBruto - totalDescuentos);

  const periodo = await prisma.payrollPeriod.upsert({
    where: { companyId_year_month: { companyId, year, month } },
    create: { companyId, year, month },
    update: {},
  });

  const liquidacion = await prisma.liquidation.upsert({
    where: {
      periodId_employeeId_type: {
        periodId: periodo.id,
        employeeId,
        type: LiquidationType.LIQUIDACION_FINAL,
      },
    },
    create: {
      periodId: periodo.id,
      employeeId,
      type: LiquidationType.LIQUIDACION_FINAL,
      status: LiquidationStatus.BORRADOR,
      year,
      month,
      diasTrabajados: diasTrabajadosAnio,
      totalHaberes: totalBruto,
      totalDescuentos,
      totalPatronal: aportesPatronales.total,
      liquidoPercibir,
      parametersSnapshot: { bpc: params.bpc.toString(), fechaEgreso: fechaEgreso.toISOString() },
    },
    update: {
      status: LiquidationStatus.BORRADOR,
      totalHaberes: totalBruto,
      totalDescuentos,
      totalPatronal: aportesPatronales.total,
      liquidoPercibir,
    },
  });

  // PRESERVAR los conceptos agregados A MANO al regenerar (ajustes, retención
  // judicial, viáticos, partidas de egreso cargadas a mano, etc.): se borran solo
  // los ítems que arma el cálculo automático. Así regenerar NO pierde lo manual.
  const itemsPrevios = await prisma.payrollItem.findMany({ where: { liquidationId: liquidacion.id } });
  const esManualFinal = (it: { concepto: string; calculationDetail: unknown }) =>
    it.concepto.startsWith('AJUSTE')
    || (it.calculationDetail as { egresoManual?: boolean } | null)?.egresoManual === true
    || ['FALTAS', 'HORAS_TARDE', 'DESCANSO_TRABAJADO', 'REINTEGRO_GASTOS', 'RETENCION_JUDICIAL', 'VIATICOS', 'VIATICOS_GRAVADOS', 'PRIMA_ANTIGUEDAD'].includes(it.concepto);
  const manualIds = itemsPrevios.filter(esManualFinal).map((i) => i.id);
  if (manualIds.length > 0) {
    await prisma.payrollItem.deleteMany({ where: { liquidationId: liquidacion.id, id: { notIn: manualIds } } });
  } else {
    await prisma.payrollItem.deleteMany({ where: { liquidationId: liquidacion.id } });
  }
  await prisma.payrollItem.createMany({
    data: [
      // HABERES. Indemnización (IPD) solo por despido; EXENTA. Sin preaviso (no aplica en Uruguay).
      ...(indemnizacion > 0n ? [{
        liquidationId: liquidacion.id, employeeId, itemType: ItemType.HABER,
        concepto: 'INDEMNIZACION', descripcion: `Indemnización por despido (${mesesIndemnizacion} meses)`,
        baseCalculo: salarioBase, rate: null, amount: indemnizacion,
        calculationDetail: { mesesIndemnizacion, antiguedadAnios } as unknown as Prisma.InputJsonValue,
      }] : []),
      // INCIDENCIAS DEL IPD (EXENTAS de aportes e IRPF). Solo con indemnización.
      ...(incIpdAguinaldo > 0n ? [{
        liquidationId: liquidacion.id, employeeId, itemType: ItemType.HABER,
        concepto: 'INC_IPD_AGUINALDO', descripcion: `Inc. IPD en Aguin. ${mesesIndemnizacion} x ${incIpdAguinaldoUnitTxt}`,
        baseCalculo: salarioBase, rate: null, amount: incIpdAguinaldo,
        calculationDetail: { incidenciaIpd: true, exento: true, mesesIndemnizacion } as unknown as Prisma.InputJsonValue,
      }] : []),
      ...(incIpdLicencia > 0n ? [{
        liquidationId: liquidacion.id, employeeId, itemType: ItemType.HABER,
        concepto: 'INC_IPD_LICENCIA', descripcion: `Inc. IPD en Licencia ${diasIncidenciaIpdTxt} x ${jornalTxt}`,
        baseCalculo: jornalNominal, rate: null, amount: incIpdLicencia,
        calculationDetail: { incidenciaIpd: true, exento: true, dias: diasIncidenciaIpd } as unknown as Prisma.InputJsonValue,
      }] : []),
      ...(incIpdSV > 0n ? [{
        liquidationId: liquidacion.id, employeeId, itemType: ItemType.HABER,
        concepto: 'INC_IPD_SV', descripcion: `Inc. IPD en S. V. ${diasIncidenciaIpdTxt} x ${jornalLiquidoSVTxt}`,
        baseCalculo: jornalLiquidoSV, rate: null, amount: incIpdSV,
        calculationDetail: { incidenciaIpd: true, exento: true, dias: diasIncidenciaIpd } as unknown as Prisma.InputJsonValue,
      }] : []),
      // Licencia / salario vacacional del AÑO ANTERIOR no gozados (saldo arrastrado).
      // Gravados IRPF, exentos de aportes; jornal actual.
      ...(licAnioAnterior > 0n ? [{
        liquidationId: liquidacion.id, employeeId, itemType: ItemType.HABER,
        concepto: 'LICENCIA_PENDIENTE', descripcion: `Licencia No Gozada (Año Anterior) ${diasAnioAnteriorTxt} x ${jornalTxt}`,
        baseCalculo: jornalNominal, rate: null, amount: licAnioAnterior,
        calculationDetail: { diasAnioAnterior, exento: true } as unknown as Prisma.InputJsonValue,
      }] : []),
      ...(svAnioAnterior > 0n ? [{
        liquidationId: liquidacion.id, employeeId, itemType: ItemType.HABER,
        concepto: 'SALARIO_VACACIONAL', descripcion: `Salario Vacacional (Año Anterior) ${diasAnioAnteriorTxt} x ${jornalLiquidoSVTxt}`,
        baseCalculo: jornalLiquidoSV, rate: null, amount: svAnioAnterior,
        calculationDetail: { diasAnioAnterior, exento: true } as unknown as Prisma.InputJsonValue,
      }] : []),
      // Licencia no gozada + salario vacacional por egreso: días × jornal nominal, EXENTOS.
      ...(licenciaNoGozada > 0n ? [{
        liquidationId: liquidacion.id, employeeId, itemType: ItemType.HABER,
        concepto: 'LICENCIA_NO_GOZADA', descripcion: `Lic. No Gozada ${diasNoGozadasTxt} x ${jornalTxt}`,
        baseCalculo: jornalNominal, rate: null, amount: licenciaNoGozada,
        calculationDetail: { diasNoGozadas, diasTomados, exento: true } as unknown as Prisma.InputJsonValue,
      }] : []),
      ...(salarioVacacionalEgreso > 0n ? [{
        liquidationId: liquidacion.id, employeeId, itemType: ItemType.HABER,
        concepto: 'SALARIO_VACACIONAL', descripcion: `Salario Vacacional x Egreso ${diasNoGozadasTxt} x ${jornalTxt}`,
        baseCalculo: jornalNominal, rate: null, amount: salarioVacacionalEgreso,
        calculationDetail: { diasNoGozadas, exento: true } as unknown as Prisma.InputJsonValue,
      }] : []),
      // Aguinaldo por egreso (GRAVADO): 1/12 de los haberes del semestre en curso.
      ...(aguinaldoEgreso > 0n ? [{
        liquidationId: liquidacion.id, employeeId, itemType: ItemType.HABER,
        concepto: 'AGUINALDO', descripcion: 'Aguinaldo',
        baseCalculo: null, rate: null, amount: aguinaldoEgreso,
        calculationDetail: { haberesSemestre: haberesSemestre.toString(), formula: 'haberes_semestre_en_curso/12' } as unknown as Prisma.InputJsonValue,
      }] : []),
      // DESCUENTOS: solo sobre el aguinaldo (única partida gravada de la final).
      ...(aguinaldoEgreso > 0n ? [
        {
          liquidationId: liquidacion.id, employeeId, itemType: ItemType.DESCUENTO_OBRERO,
          concepto: 'BPS_JUBILATORIO', descripcion: 'BPS Jubilatorio',
          baseCalculo: baseBpsIrpf, rate: params.bpsJubilatorioRate, amount: aportesObreros.jubilatorio,
          calculationDetail: Prisma.DbNull,
        },
        {
          liquidationId: liquidacion.id, employeeId, itemType: ItemType.DESCUENTO_OBRERO,
          concepto: 'FONASA', descripcion: 'FONASA (Seguro por Enfermedad)',
          baseCalculo: baseBpsIrpf, rate: aportesObreros.detail.fonasaSeguroRate, amount: aportesObreros.fonasaBasico,
          calculationDetail: Prisma.DbNull,
        },
        {
          // SIEMPRE figura, aun en 0 ("Adicional Fonasa 0%", estilo GNS).
          liquidationId: liquidacion.id, employeeId, itemType: ItemType.DESCUENTO_OBRERO,
          concepto: 'FONASA_ADICIONAL', descripcion: 'Adicional FONASA',
          baseCalculo: baseBpsIrpf, rate: aportesObreros.detail.fonasaAdicionalRate, amount: aportesObreros.fonasaFamilia,
          calculationDetail: Prisma.DbNull,
        },
        {
          liquidationId: liquidacion.id, employeeId, itemType: ItemType.DESCUENTO_OBRERO,
          concepto: 'FRL', descripcion: 'Fondo de Reconversión Laboral',
          baseCalculo: baseBpsIrpf, rate: params.frlObreroRate, amount: aportesObreros.frl,
          calculationDetail: Prisma.DbNull,
        },
        {
          // El IRPF figura SIEMPRE, aun en 0,00 (estilo GNS).
          liquidationId: liquidacion.id, employeeId, itemType: ItemType.DESCUENTO_OBRERO,
          concepto: 'IRPF', descripcion: 'IRPF',
          baseCalculo: baseBpsIrpf, rate: null, amount: irpfResult.retencionMensual,
          calculationDetail: Prisma.DbNull,
        },
      ] : []),
    ],
  });

  // Nota: la desvinculación de la persona (inactivar / fechaEgreso) la maneja
  // el endpoint de baja según si le quedan contratos vigentes en otras empresas.

  // IRPF por TRABAJADOR y MES: la licencia no gozada y el salario vacacional por
  // egreso integran la base de IRPF; el aguinaldo por egreso va aparte.
  await recalcularIrpfMensual(employeeId, year, month, companyId);

  // Recomputar los totales desde TODOS los ítems (incluye los conceptos manuales
  // preservados), ya con el IRPF definitivo.
  const todosItems = await prisma.payrollItem.findMany({
    where: { liquidationId: liquidacion.id }, select: { itemType: true, amount: true },
  });
  const thFinal = todosItems.filter((i) => i.itemType === ItemType.HABER).reduce((s, i) => s + i.amount, 0n);
  const tdFinal = todosItems.filter((i) => i.itemType === ItemType.DESCUENTO_OBRERO).reduce((s, i) => s + i.amount, 0n);
  await prisma.liquidation.update({
    where: { id: liquidacion.id },
    data: { totalHaberes: thFinal, totalDescuentos: tdFinal, liquidoPercibir: maxBigInt(0n, thFinal - tdFinal) },
  });

  // MEMORIA / CONTROL DE SALDO: registrar los días de licencia que se LIQUIDAN en
  // la final (no gozados pagados), para que el saldo refleje el pago.
  //  - año en curso: los días no gozados que se pagan.
  //  - año anterior: los días arrastrados que se liquidan.
  await registrarDiasLiquidadosFinal(employeeId, year, diasNoGozadas, companyId);
  if (diasAnioAnterior > 0) await registrarDiasLiquidadosFinal(employeeId, year - 1, diasAnioAnterior, companyId);

  return {
    liquidacionId: liquidacion.id,
    indemnizacion,
    aguinaldoEgreso,
    licenciaNoGozada,
    salarioVacacionalEgreso,
    diasNoGozadas,
    diasAnioAnterior,
    totalBruto,
    totalDescuentos,
    liquidoPercibir,
    antiguedadAnios,
    antiguedadMeses,
    mesesIndemnizacion,
  };
}

// Registra en el saldo de licencia (VacationAccrual) los días que se LIQUIDAN en
// una liquidación final (días no gozados pagados). Idempotente: SETEA el total
// (salarios vacacionales gozados confirmados + días pagados en la final), no
// incrementa, así regenerar la final no duplica. Así el saldo pendiente baja al
// pagar los días en el egreso ("la final descuenta lo pagado").
async function registrarDiasLiquidadosFinal(
  employeeId: string, year: number, diasPagados: number, companyId?: string,
): Promise<void> {
  const trunc2 = (n: number) => Math.floor(n * 100) / 100;
  const tomadosSV = await diasVacacionalesTomados(employeeId, year);
  const total = trunc2(tomadosSV + Math.max(0, diasPagados));
  const emp = await prisma.employee.findUnique({ where: { id: employeeId }, select: { fechaIngreso: true } });
  const accrual = await prisma.vacationAccrual.findUnique({ where: { employeeId_year: { employeeId, year } } });
  const corresponden = accrual?.diasCorresponden
    ?? (emp ? diasLicenciaCorrespondientes(calcularAntiguedad(emp.fechaIngreso, new Date(year, 11, 31))) : total);
  await prisma.vacationAccrual.upsert({
    where: { employeeId_year: { employeeId, year } },
    create: { employeeId, year, diasCorresponden: corresponden, diasTomados: total, diasPendientes: Math.max(0, trunc2(corresponden - total)) },
    update: { diasTomados: total, diasPendientes: Math.max(0, trunc2(corresponden - total)) },
  });
}

// Agrega a una liquidación FINAL las INCIDENCIAS del IPD (aguinaldo/licencia/
// salario vacacional sobre la indemnización) que FALTEN. Idempotente: si ya
// existen no hace nada. Sirve para que, al RECALCULAR una final vieja (generada
// antes de que existieran las incidencias), aparezcan sin tener que borrar y
// volver a generar. No toca ninguna otra partida. Fórmulas idénticas a las de
// `calcularLiquidacionFinal` (validadas contra GNS, recibo Rosell).
export async function agregarIncidenciasIpdFaltantes(liquidationId: string): Promise<boolean> {
  const liq = await prisma.liquidation.findUnique({
    where: { id: liquidationId },
    include: { items: true, period: true },
  });
  if (!liq || liq.type !== LiquidationType.LIQUIDACION_FINAL) return false;
  if (liq.status !== LiquidationStatus.BORRADOR) return false;

  const indem = liq.items.find((i) => i.concepto === 'INDEMNIZACION');
  const salarioBase = indem?.baseCalculo ?? 0n;
  if (!indem || indem.amount <= 0n || salarioBase <= 0n) return false; // sin IPD, no hay incidencias

  const det = indem.calculationDetail as { mesesIndemnizacion?: number; antiguedadAnios?: number } | null;
  const meses = det?.mesesIndemnizacion ?? Number(indem.amount / salarioBase);
  if (meses <= 0) return false;

  const companyId = liq.period?.companyId ?? undefined;
  const asOf = new Date(liq.year, liq.month - 1, 1);
  const params = await parametersService.getPayrollParameters(asOf);
  const employee = await prisma.employee.findUnique({ where: { id: liq.employeeId } });
  const antiguedadAnios = det?.antiguedadAnios
    ?? (employee ? Math.floor(calcularAntiguedadMeses(employee.fechaIngreso, asOf) / 12) : 0);
  const diasLicAnuales = diasLicenciaCorrespondientes(antiguedadAnios);
  const jornalNominal = multiplyFraction(salarioBase, 1, 30);
  const jornalTxt = (Number(jornalNominal) / 100).toFixed(2);

  const bseRate = companyId
    ? ((await prisma.company.findUnique({ where: { id: companyId }, select: { bseRate: true } }))?.bseRate ?? 0)
    : 0;
  // Contrato del egreso (incluye el inactivo tras la baja) para el seguro de salud.
  const snap = liq.parametersSnapshot as { fechaEgreso?: string } | null;
  const fechaEgresoRef = snap?.fechaEgreso ? new Date(snap.fechaEgreso) : asOf;
  const contrato = await resolverContratoEgreso(liq.employeeId, fechaEgresoRef, companyId);
  const cargasVac = fonasaCargasDeSeguroSalud(contrato?.seguroSalud);
  const { base: baseVac } = await baseVacacionalPromedio(liq.employeeId, liq.year, liq.month, companyId, salarioBase);
  const aportesVac = calcularAportesObreros({
    salarioNominal: baseVac,
    hijosACargo: cargasVac ? (cargasVac.hijos ? 1 : 0) : (employee?.hijosACargo ?? 0),
    conyugeACargo: cargasVac ? cargasVac.conyuge : (employee?.conyugeACargo ?? false),
    params, bseRateEmpresa: bseRate,
  });
  const jornalLiquidoSV = multiplyFraction(maxBigInt(0n, baseVac - aportesVac.total), 1, 30);
  const jornalLiquidoSVTxt = (Number(jornalLiquidoSV) / 100).toFixed(2);

  const trunc2 = (n: number) => Math.floor(n * 100) / 100;
  const dias = trunc2((diasLicAnuales * meses) / 12);
  const diasTxt = dias.toFixed(2);

  const partidas = [
    { concepto: 'INC_IPD_AGUINALDO', descripcion: `Inc. IPD en Aguin. ${meses} x ${(Number(salarioBase) / 12 / 100).toFixed(2)}`,
      baseCalculo: salarioBase, amount: BigInt(Math.round((Number(salarioBase) * meses) / 12)), detail: { incidenciaIpd: true, exento: true, mesesIndemnizacion: meses } },
    { concepto: 'INC_IPD_LICENCIA', descripcion: `Inc. IPD en Licencia ${diasTxt} x ${jornalTxt}`,
      baseCalculo: jornalNominal, amount: BigInt(Math.round(Number(jornalNominal) * dias)), detail: { incidenciaIpd: true, exento: true, dias } },
    { concepto: 'INC_IPD_SV', descripcion: `Inc. IPD en S. V. ${diasTxt} x ${jornalLiquidoSVTxt}`,
      baseCalculo: jornalLiquidoSV, amount: BigInt(Math.round(Number(jornalLiquidoSV) * dias)), detail: { incidenciaIpd: true, exento: true, dias } },
  ];

  let agregado = false;
  for (const p of partidas) {
    if (p.amount <= 0n) continue;
    if (liq.items.some((i) => i.concepto === p.concepto)) continue; // ya existe → no duplicar
    await prisma.payrollItem.create({
      data: {
        liquidationId, employeeId: liq.employeeId, itemType: ItemType.HABER,
        concepto: p.concepto, descripcion: p.descripcion, baseCalculo: p.baseCalculo, rate: null,
        amount: p.amount, calculationDetail: p.detail as unknown as Prisma.InputJsonValue,
      },
    });
    agregado = true;
  }
  return agregado;
}
