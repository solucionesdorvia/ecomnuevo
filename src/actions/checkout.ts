"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { clearCartCookie, getCart } from "@/lib/cart";
import { validateDocumento } from "@/lib/documento";
import { getTaxIdValidator } from "@/lib/tax-id";
import { createOrderFromCart, OrderError } from "@/lib/orders";
import { cardPaymentsEnabled, getPaymentProvider, getProviderByName } from "@/lib/payments";
import { getMailer } from "@/lib/mailer";
import { newOrderOpsMail, transferInstructionsMail } from "@/lib/mailer/templates";

export type CheckoutState = { error?: string };

const newAddressSchema = z.object({
  street: z.string().trim().min(4, "Ingresá calle y número."),
  apartment: z.string().trim().optional(),
  city: z.string().trim().min(2, "Ingresá la localidad."),
  province: z.string().trim().min(2, "Elegí la provincia."),
  zipCode: z.string().trim().min(3, "Ingresá el código postal."),
  phone: z.string().trim().min(6, "Ingresá un teléfono de contacto."),
});

export async function startCheckout(_prev: CheckoutState, formData: FormData): Promise<CheckoutState> {
  const user = await requireUser("/checkout");
  const cart = await getCart();
  if (cart.items.length === 0) redirect("/carrito");

  // Documento: el comprador es el importador — obligatorio y validado.
  const doc = validateDocumento(String(formData.get("documento") ?? ""));
  if (!doc.ok) return { error: doc.error };

  // Validación del documento detrás de la interfaz TaxIdValidator:
  //  - mock (default): solo formato (equivale a lo de arriba).
  //  - afipsdk: consulta el padrón real de ARCA por el CUIT.
  // Se envuelve en try/catch para que un problema del padrón no tire un 500.
  try {
    const taxCheck = await getTaxIdValidator().validate(doc.type, doc.normalized);
    if (!taxCheck.valid) return { error: taxCheck.reason };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "No se pudo validar el documento." };
  }

  // Dirección: una guardada o una nueva
  let addressId = String(formData.get("addressId") ?? "");
  if (addressId === "nueva" || !addressId) {
    const parsed = newAddressSchema.safeParse({
      street: formData.get("street"),
      apartment: formData.get("apartment") || undefined,
      city: formData.get("city"),
      province: formData.get("province"),
      zipCode: formData.get("zipCode"),
      phone: formData.get("phone"),
    });
    if (!parsed.success) return { error: parsed.error.issues[0].message };
    const created = await db.address.create({
      data: { userId: user.id, ...parsed.data, apartment: parsed.data.apartment ?? null },
    });
    addressId = created.id;
  }

  try {
    const order = await createOrderFromCart({
      userId: user.id,
      addressId,
      docType: doc.type,
      docNumber: doc.normalized,
      cart,
    });
    // Método elegido en el checkout: "tarjeta" (pasarela) o "transferencia".
    // Sin pasarela real habilitada, todo va por transferencia (no se confía en el form).
    const metodo = cardPaymentsEnabled() ? String(formData.get("metodo") ?? "tarjeta") : "transferencia";
    const provider = metodo === "transferencia" ? getProviderByName("transferencia") : getPaymentProvider();
    const address = await db.address.findUniqueOrThrow({ where: { id: addressId } });
    let checkout;
    try {
      checkout = await provider.createCheckout({
        orderId: order.id,
        orderNumber: order.number,
        totalUsd: order.totalUsd.toNumber(),
        customerEmail: user.email,
        successUrl: `/checkout/confirmacion?pedido=${order.id}`,
        cancelUrl: `/checkout?cancelado=1`,
        errorUrl: `/checkout?error=pago`,
        customer: {
          name: user.name,
          docType: doc.type,
          docNumber: doc.normalized,
          address: {
            street: address.street,
            apartment: address.apartment,
            city: address.city,
            province: address.province,
            zipCode: address.zipCode,
            phone: address.phone,
          },
        },
      });
    } catch (e) {
      // La pasarela está caída o rechazó los datos: no se cobró nada. El pedido
      // queda FALLIDO (no aparece en ninguna lista), el carrito sigue intacto y
      // el cliente puede reintentar o pasarse a transferencia.
      console.error(`[checkout] ${provider.name} no pudo iniciar el pago del pedido ${order.number}:`, e);
      await db.order.update({
        where: { id: order.id },
        data: { paymentProvider: provider.name, paymentStatus: "FALLIDO" },
      });
      return {
        error: "No pudimos abrir el pago con tarjeta. No se te cobró nada: probá de nuevo en un rato o elegí transferencia.",
      };
    }
    await db.order.update({
      where: { id: order.id },
      data: { paymentProvider: provider.name, paymentExternalId: checkout.externalId },
    });
    // Guardar el documento como default del usuario para la próxima
    await db.user.update({
      where: { id: user.id },
      data: { docType: doc.type, docNumber: doc.normalized },
    });
    // En transferencia el pedido ya quedó creado (PENDIENTE): el carrito no
    // hace más falta. En tarjeta se vacía recién al confirmarse el pago.
    if (metodo === "transferencia") {
      await clearCartCookie();
      // Al cliente: los datos para transferir (por si cierra la pestaña).
      // Al equipo: aviso de pedido nuevo para estar atentos al comprobante.
      // Un mail caído no puede dejar al cliente sin la página de pago: el pedido ya existe.
      const mailer = getMailer();
      const send = (m: Parameters<typeof mailer.send>[0]) =>
        mailer.send(m).catch((e) => console.error("[checkout] no se pudo enviar el mail:", e));
      await send(
        transferInstructionsMail({
          to: user.email,
          name: user.name,
          orderId: order.id,
          orderNumber: order.number,
          totalUsd: order.totalUsd.toNumber(),
        }),
      );
      const ops = process.env.OPS_EMAIL;
      if (ops) {
        await send(
          newOrderOpsMail({
            to: ops,
            orderId: order.id,
            orderNumber: order.number,
            totalUsd: order.totalUsd.toNumber(),
            customer: user.name,
            metodo: "transferencia",
          }),
        );
      }
    }
    redirect(checkout.redirectUrl);
  } catch (e) {
    if (e instanceof OrderError) return { error: e.message };
    throw e;
  }
}

/** Cierre de compra tras un pago confirmado: vacía el carrito y va al pedido. */
export async function finishPurchase(orderId: string): Promise<void> {
  const user = await requireUser();
  const order = await db.order.findFirst({ where: { id: orderId, userId: user.id } });
  if (!order || order.paymentStatus !== "PAGADO") redirect("/checkout?error=pago");
  await clearCartCookie();
  redirect(`/mis-pedidos/${orderId}?nuevo=1`);
}
