"use client";

import { startTransition, useActionState, useState } from "react";
import type { LogisticState } from "@prisma/client";
import { advanceState, type AdvanceState } from "@/actions/operador";
import { STATE_LABEL } from "@/lib/estados";
import { Button } from "@/components/ui/button";
import { Label, Select, Textarea } from "@/components/ui/input";

export function AdvanceStateForm({
  orderId,
  nextStates,
  paidWithGetnet = false,
}: {
  orderId: string;
  nextStates: LogisticState[];
  /** Cobrado con Getnet: si la devolución por API falla, se puede declarar hecha en el Portal. */
  paidWithGetnet?: boolean;
}) {
  const [elegido, setElegido] = useState<string>("");
  const [note, setNote] = useState("");
  const [state, formAction, pending] = useActionState<AdvanceState, FormData>(async (prev, formData) => {
    const r = await advanceState(prev, formData);
    if (r.ok) {
      setNote("");
      setElegido("");
    }
    return r;
  }, {});
  const toState = nextStates.find((s) => s === elegido) ?? nextStates[0] ?? "";
  const cancelling = toState === "CANCELADO";

  if (nextStates.length === 0) {
    return <p className="text-sm text-muted">Este pedido llegó a un estado final: no hay más transiciones.</p>;
  }

  return (
    // onSubmit y no action: con action React resetea el form tras cada envío, el
    // select volvía a la primera opción y reintentar una cancelación fallida
    // avanzaba el pedido en vez de cancelarlo.
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const formData = new FormData(e.currentTarget);
        startTransition(() => formAction(formData));
      }}
      className="flex flex-col gap-3"
    >
      <input type="hidden" name="orderId" value={orderId} />
      <div>
        <Label htmlFor="toState">Avanzar a</Label>
        <Select id="toState" name="toState" value={toState} onChange={(e) => setElegido(e.target.value)}>
          {nextStates.map((s) => (
            <option key={s} value={s}>
              {STATE_LABEL[s]}
            </option>
          ))}
        </Select>
      </div>
      <div>
        <Label htmlFor="note">
          {cancelling ? "Motivo de la cancelación (obligatorio)" : "Nota para el cliente (opcional)"}
        </Label>
        <Textarea
          id="note"
          name="note"
          rows={2}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          required={cancelling}
          placeholder={
            cancelling
              ? "Ej.: el proveedor discontinuó el modelo; se reembolsa el pago."
              : "Ej.: número de tracking del proveedor, demora estimada…"
          }
        />
      </div>
      {state.error && <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{state.error}</p>}
      {cancelling && paidWithGetnet && state.refundFailed && (
        <label className="flex items-start gap-2.5 rounded-lg border border-border p-3 text-sm">
          <input type="checkbox" name="refundedInPortal" value="1" className="mt-0.5 size-4 accent-primary" />
          <span>
            Ya devolví el pago desde el Portal de Getnet.
            <span className="mt-0.5 block text-xs text-muted">
              Marcalo solo si la devolución ya figura en el Portal: acá no se devuelve nada, solo queda registrado.
            </span>
          </span>
        </label>
      )}
      {state.ok && !pending && (
        <p className="rounded-lg bg-success/10 p-3 text-sm text-success">
          Estado actualizado. Se le avisó al cliente por email.
        </p>
      )}
      <Button type="submit" variant={cancelling ? "danger" : "primary"} disabled={pending}>
        {pending ? "Guardando…" : cancelling ? "Cancelar el pedido" : "Confirmar avance"}
      </Button>
    </form>
  );
}
