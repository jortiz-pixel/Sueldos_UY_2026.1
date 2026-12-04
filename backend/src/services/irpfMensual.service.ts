/**
 * IRPF MENSUAL ACUMULADO POR TRABAJADOR
 *
 * El IRPF (Cat. II) se calcula por TRABAJADOR y MES, no por recibo. Un trabajador
 * puede tener en el mismo mes varios recibos (mensual, salario vacacional,
 * liquidación final por egreso): si el IRPF se calculara de cada uno por separado
 * podría dar $0 en todos aunque, sumadas las partidas del mes, sí corresponda
 * retención. Este servicio:
 *   1. junta la renta gravada por IRPF de todos los recibos del mes (sueldo,
 *      comisiones, licencia no gozada, salario vacacional y demás partidas
 *      gravadas por IRPF — codBps 1 y 5), EXCLUYENDO el aguinaldo (tratamiento
 *      separado), la indemnización y las partidas no gravadas;
 *   2. calcula el IRPF total del mes UNA sola vez (proyección anual + franjas +
 *      deducciones sobre los aportes reales del mes);
 *   3. lo reparte PROPORCIONALMENTE entre los recibos según su renta gravada;
 *   4. al recibo de egreso le suma, además, el IRPF propio del aguinaldo por
 *      egreso (que mantiene su tratamiento separado);
 *   5. actualiza el ítem IRPF y los totales de cada recibo.
 * Se dispara automáticamente al generar/editar/recalcular/borrar cualquier recibo.
 */
import { LiquidationType, LiquidationStatus, ItemType, Prisma } from '@prisma/client';
import { prisma } from '../utils/prisma';
import { calcularIrpfMensual } from './irpf.service';
import { parametersService } from './parameters.service';
import { recalcularFondosConstruccion } from './construccion.service';

// Haberes que NO integran la base ORDINARIA de IRPF del mes.
const IRPF_EXENTO = new Set([
  'AGUINALDO',        // tratamiento separado (se suma aparte al recibo de egreso)
  'INDEMNIZACION',    // IPD por despido: exenta de IRPF
  'PREAVISO',         // no aplica en Uruguay
  'REINTEGRO_GASTOS', // no gravado
  'VIATICOS',         // no gravado (VIATICOS_GRAVADOS sí integra)
  'AJUSTE_NO_GRAVADO',
  // Incidencias del IPD (aguinaldo/licencia/salario vacacional sobre la
  // indemnización): integran el complejo indemnizatorio → exentas de IRPF.
  'INC_IPD_AGUINALDO', 'INC_IPD_LICENCIA', 'INC_IPD_SV',
]);

type ItemLite = { concepto: string; itemType: ItemType; amount: bigint };
const sum = (items: ItemLite[], pred: (i: ItemLite) => boolean) =>
  items.filter(pred).reduce((s, i) => s + i.amount, 0n);

const TIPOS_IRPF = [LiquidationType.MENSUAL, LiquidationType.LICENCIA, LiquidationType.LIQUIDACION_FINAL];

export async function recalcularIrpfMensual(
  employeeId: string, year: number, month: number, companyId?: string,
): Promise<void> {
  const liqs = await prisma.liquidation.findMany({
    where: {
      employeeId, year, month,
      type: { in: TIPOS_IRPF },
      status: { not: LiquidationStatus.ANULADO },
      ...(companyId ? { period: { is: { companyId } } } : {}),
    },
    include: { items: true },
  });
  if (liqs.length === 0) return;

  const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
  if (!employee) return;
  const params = await parametersService.getPayrollParameters(new Date(year, month - 1, 1));

  // Renta IRPF por recibo + aportes deducibles del mes (los del sueldo; los de la
  // final son sobre el aguinaldo y NO integran la deducción ordinaria).
  let rentaTotal = 0n, dedJub = 0n, dedFonasa = 0n, dedFrl = 0n;
  const filas = liqs.map((l) => {
    const items = l.items as ItemLite[];
    const rentaIrpf = sum(items, (i) => i.itemType === ItemType.HABER && !IRPF_EXENTO.has(i.concepto));
    rentaTotal += rentaIrpf;
    if (l.type === LiquidationType.MENSUAL) {
      dedJub += sum(items, (i) => i.concepto === 'BPS_JUBILATORIO');
      dedFonasa += sum(items, (i) => i.concepto === 'FONASA' || i.concepto === 'FONASA_ADICIONAL');
      dedFrl += sum(items, (i) => i.concepto === 'FRL');
    }
    // IRPF propio del aguinaldo por egreso (tratamiento separado), recalculado
    // desde los ítems de ESTE recibo (aguinaldo + sus aportes).
    const aguinaldo = sum(items, (i) => i.itemType === ItemType.HABER && i.concepto === 'AGUINALDO');
    let irpfAguinaldo = 0n;
    if (aguinaldo > 0n) {
      irpfAguinaldo = calcularIrpfMensual({
        salarioNominal: aguinaldo,
        bpsMensual: sum(items, (i) => i.concepto === 'BPS_JUBILATORIO'),
        fonasaMensual: sum(items, (i) => i.concepto === 'FONASA' || i.concepto === 'FONASA_ADICIONAL'),
        frlMensual: sum(items, (i) => i.concepto === 'FRL'),
        hijosACargo: employee.hijosACargo,
        hijosDiscapacitados: employee.hijosDiscapacitados,
        conyugeACargo: employee.conyugeACargo,
        params,
      }).retencionMensual;
    }
    const irpfItem = l.items.find((i) => i.concepto === 'IRPF');
    return { liq: l, rentaIrpf, irpfAguinaldo, irpfItemId: irpfItem?.id ?? null, irpfActual: irpfItem?.amount ?? 0n };
  });

  // IRPF ordinario total del mes (una sola vez) sobre la renta acumulada.
  const irpfOrdinarioMes = rentaTotal > 0n
    ? calcularIrpfMensual({
        salarioNominal: rentaTotal,
        bpsMensual: dedJub, fonasaMensual: dedFonasa, frlMensual: dedFrl,
        hijosACargo: employee.hijosACargo,
        hijosDiscapacitados: employee.hijosDiscapacitados,
        conyugeACargo: employee.conyugeACargo,
        params,
      }).retencionMensual
    : 0n;

  // Reparto del IRPF ORDINARIO del mes (estilo GNS): el impuesto se CONCENTRA en
  // los recibos que "llevan" la retención —MENSUAL y LIQUIDACIÓN FINAL—, aunque la
  // renta de los recibos de LICENCIA (salario vacacional) SÍ integre la base del
  // mes. Es decir: el salario vacacional es EXENTO de aportes pero GRAVADO por
  // IRPF; su renta se suma a la base y el impuesto resultante se cobra ENTERO en
  // la mensualidad (el recibo de vacacional queda en 0), tal como lo hace GNS
  // (validado contra José Luis Bermúdez, MI CASA SA, 11/2026: mensual 293,70 sobre
  // computable 66.157,35 = 51.362,34 del mes + 14.796,42 del vacacional).
  // Si en el mes no hubiera mensual ni final, se reparte entre todos los recibos
  // para no perder la retención.
  const esDestinatario = (t: LiquidationType) =>
    t === LiquidationType.MENSUAL || t === LiquidationType.LIQUIDACION_FINAL;
  const hayDestinatario = filas.some((f) => esDestinatario(f.liq.type));
  const participa = (t: LiquidationType) => !hayDestinatario || esDestinatario(t);
  const rentaDestinatarios = filas.reduce(
    (s, f) => s + (participa(f.liq.type) ? f.rentaIrpf : 0n), 0n);

  // Base IRPF que REPRESENTA cada recibo (para el "Monto computable IRPF" del
  // recibo): el destinatario muestra su parte de la base TOTAL del mes (así la
  // mensualidad exhibe 66.157,35, no solo 51.362,34); los no destinatarios
  // (vacacional) muestran su propia renta aunque su IRPF vaya en 0.
  let asignado = 0n;
  const shares = filas.map((f) => {
    const share = participa(f.liq.type) && rentaDestinatarios > 0n
      ? (irpfOrdinarioMes * f.rentaIrpf) / rentaDestinatarios
      : 0n;
    asignado += share;
    return share;
  });
  const baseRecibo = filas.map((f) =>
    participa(f.liq.type) && rentaDestinatarios > 0n
      ? (rentaTotal * f.rentaIrpf) / rentaDestinatarios
      : f.rentaIrpf);
  // Resto de redondeo al destinatario de mayor renta.
  const resto = irpfOrdinarioMes - asignado;
  if (resto > 0n && filas.length > 0) {
    let idx = -1;
    for (let i = 0; i < filas.length; i++) {
      if (participa(filas[i].liq.type) && (idx < 0 || filas[i].rentaIrpf > filas[idx].rentaIrpf)) idx = i;
    }
    if (idx >= 0) shares[idx] += resto;
  }

  // Aplicar a cada recibo: IRPF = parte ordinaria + IRPF del aguinaldo propio.
  for (let i = 0; i < filas.length; i++) {
    const f = filas[i];
    const nuevoIrpf = shares[i] + f.irpfAguinaldo;
    const detalle = {
      metodo: 'IRPF mensual acumulado (concentrado en mensual/final, estilo GNS)',
      rentaMesIrpf: rentaTotal.toString(),
      irpfOrdinarioMes: irpfOrdinarioMes.toString(),
      rentaRecibo: f.rentaIrpf.toString(),
      baseComputableRecibo: baseRecibo[i].toString(),
      parteOrdinaria: shares[i].toString(),
      irpfAguinaldo: f.irpfAguinaldo.toString(),
    } as unknown as Prisma.InputJsonValue;

    if (f.irpfItemId) {
      await prisma.payrollItem.update({
        where: { id: f.irpfItemId },
        data: { amount: nuevoIrpf, baseCalculo: baseRecibo[i], calculationDetail: detalle },
      });
    } else {
      await prisma.payrollItem.create({
        data: {
          liquidationId: f.liq.id, employeeId, itemType: ItemType.DESCUENTO_OBRERO,
          concepto: 'IRPF', descripcion: 'IRPF', baseCalculo: baseRecibo[i], rate: null,
          amount: nuevoIrpf, calculationDetail: detalle,
        },
      });
    }
    const delta = nuevoIrpf - f.irpfActual;
    if (delta !== 0n) {
      await prisma.liquidation.update({
        where: { id: f.liq.id },
        data: {
          totalDescuentos: f.liq.totalDescuentos + delta,
          liquidoPercibir: f.liq.liquidoPercibir - delta,
        },
      });
    }
  }

  // Los Fondos de la Construcción (Fondo Social / Vivienda) llevan el IRPF en su
  // base "ApliAFondos". Como el IRPF del mes se finaliza ACÁ (después de armar esa
  // base en la generación), hay que recalcular los fondos de los recibos
  // MENSUALES con el IRPF ya definitivo. Si la empresa no es de construcción, la
  // función no hace nada.
  for (const f of filas) {
    if (f.liq.type === LiquidationType.MENSUAL) await recalcularFondosConstruccion(f.liq.id);
  }
}
