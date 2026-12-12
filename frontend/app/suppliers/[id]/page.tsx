import type { Metadata } from "next";
import SupplierDetail from "./client";

export const metadata: Metadata = {
  title: "Supplier",
  description: "Supplier 360: contacts, certifications, verification, scorecard and qualification state — every change audited.",
  robots: { index: false, follow: false },
};

/** Server wrapper so the detail page gets its own metadata. */
export default async function SupplierPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // key forces a remount when the URL id changes (supplier A -> supplier B via
  // history or a palette link), because the client loads its 360 inside a
  // one-shot boot effect and would otherwise keep showing supplier A.
  return <SupplierDetail key={id} id={id} />;
}
