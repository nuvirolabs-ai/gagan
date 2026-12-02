import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Orders from "../Orders";

const mocks = vi.hoisted(() => ({
  orders: vi.fn(),
  commercialStatuses: vi.fn(),
  warehouseOrders: vi.fn(),
  warehouseOrder: vi.fn(),
  approveWarehouseOrder: vi.fn(),
  permissions: ["staff.manage"] as string[],
  packWarehouseOrder: vi.fn(),
  dispatchWarehouseOrder: vi.fn(),
  deliverWarehouseOrder: vi.fn(),
  downloadWarehouseOrderInvoicePdf: vi.fn(),
}));
vi.mock("../../api", () => ({ api: mocks, inr: (value: number) => `₹${value}` }));
vi.mock("../../useAuth", () => ({ useAuth: () => ({ permissions: mocks.permissions }) }));

const order = {
  id: "warehouse-order-1",
  status: "confirmed",
  createdAt: "2026-09-25T10:15:00.000Z",
  retailer: { id: "retailer-1", name: "North Star Retail" },
  items: [{
    id: "line-1",
    qtyOrdered: 3,
    variant: {
      unitSize: "1 kg",
      unit: "case",
      unitsPerCase: 12,
      product: { name: "Toor Dal" },
    },
  }],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.permissions = ["staff.manage"];
  mocks.orders.mockResolvedValue({ orders: [] });
  mocks.commercialStatuses.mockResolvedValue({ orders: [] });
  mocks.warehouseOrders.mockResolvedValue({ orders: [order] });
  mocks.warehouseOrder.mockResolvedValue({ order });
  mocks.packWarehouseOrder.mockResolvedValue({ order: { ...order, status: "packed" } });
});

describe("warehouse order processing", () => {
  it("shows newly placed orders in Total Orders and Pending Orders with a direct approval handoff", async () => {
    const placed = { ...order, orderNo: 175, status: "placed" };
    mocks.warehouseOrders.mockResolvedValue({ orders: [placed] });
    mocks.warehouseOrder.mockResolvedValue({ order: placed });
    render(<MemoryRouter><Orders mode="warehouse" /></MemoryRouter>);

    expect(await screen.findByText("GGN-00000175")).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("group", { name: "Order status filter tabs" }))
      .getByRole("button", { name: "2. PENDING ORDERS" }));
    await waitFor(() => expect(mocks.warehouseOrders).toHaveBeenCalledWith("pending", "all"));
    fireEvent.click(await screen.findByRole("button", { name: /GGN-00000175/ }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("Awaiting order approval")).toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: /All items validated/ })).not.toBeInTheDocument();
    expect(dialog.getByRole("link", { name: "Review in Orders" })).toHaveAttribute("href",
      "/orders?status=placed&review=warehouse-order-1");
  });

  it("lets a warehouse manager approve a pending salesperson order in the modal before packing", async () => {
    mocks.permissions = ["order.warehouse_process", "dispatch.execute"];
    const placed = { ...order, status: "placed", placedBy: "rep" };
    mocks.warehouseOrders.mockResolvedValue({ orders: [placed] });
    mocks.warehouseOrder.mockResolvedValue({ order: placed });
    const confirmed = { ...placed, status: "confirmed" };
    mocks.approveWarehouseOrder.mockImplementation(async () => {
      mocks.warehouseOrders.mockResolvedValue({ orders: [confirmed] });
      return { order: confirmed };
    });
    render(<MemoryRouter><Orders mode="warehouse" /></MemoryRouter>);

    fireEvent.click(await screen.findByRole("button", { name: /North Star Retail/ }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("button", { name: /Rate Approval/ })).toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: /Sales Order Created/ })).not.toBeInTheDocument();
    const approve = dialog.getByRole("button", { name: "Approve order" });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    expect(mocks.approveWarehouseOrder).toHaveBeenCalledWith(order.id);
    expect(await dialog.findByRole("button", { name: /Sales Order Created/ })).toBeInTheDocument();
  });

  it("requires and submits a matching route for each company document", async () => {
    const split = {
      ...order, status: "packed",
      companySalesOrders: [
        { id: "jt-order", company: "jain_traders", reference: "GGN-1-JT", routeId: null },
        { id: "pi-order", company: "padam_international", reference: "GGN-1-PI", routeId: null },
      ],
    };
    mocks.warehouseOrders.mockResolvedValue({ orders: [split] });
    mocks.warehouseOrder.mockResolvedValue({ order: split });
    mocks.dispatchWarehouseOrder.mockResolvedValue({ order: { ...split, status: "out_for_delivery" } });
    render(<MemoryRouter><Orders mode="warehouse" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: /North Star Retail/ }));
    const dialog = await screen.findByRole("dialog");
    const dispatch = await within(dialog).findByRole("button", { name: /Material Dispatched/ });
    expect(dispatch).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Jain Traders dispatch route"), { target: { value: "ROUTE-JT" } });
    expect(dispatch).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Padam International dispatch route"), { target: { value: "ROUTE-PI" } });
    fireEvent.click(dispatch);
    await waitFor(() => expect(mocks.dispatchWarehouseOrder).toHaveBeenCalledWith(order.id, [
      { companySalesOrderId: "jt-order", routeId: "ROUTE-JT" },
      { companySalesOrderId: "pi-order", routeId: "ROUTE-PI" },
    ], undefined));
  });

  it("records and downloads Jain billing while the Padam route is still outstanding", async () => {
    const jain = { id: "jt-order", company: "jain_traders", reference: "GGN-1-JT", routeId: "ROUTE-JT" };
    const padam = { id: "pi-order", company: "padam_international", reference: "GGN-1-PI", routeId: "ROUTE-PI" };
    const split = {
      ...order, status: "out_for_delivery", companySalesOrders: [jain, padam],
      items: [
        { ...order.items[0], companySalesOrderId: jain.id },
        { ...order.items[0], id: "line-2", companySalesOrderId: padam.id, qtyOrdered: 2 },
      ],
    };
    const jainInvoice = { id: "jain-invoice", invoiceNumber: 12, firmInvoiceNumber: "JT-12", sellingEntity: jain.company, total: 450 };
    mocks.warehouseOrders.mockResolvedValue({ orders: [split] });
    mocks.warehouseOrder.mockResolvedValue({ order: split });
    mocks.deliverWarehouseOrder.mockResolvedValue({ order: {
      ...split,
      companySalesOrders: [{ ...jain, deliveryResolvedAt: "2026-09-25T12:15:00Z" }, padam],
      invoices: [jainInvoice],
    } });
    mocks.downloadWarehouseOrderInvoicePdf.mockResolvedValue(undefined);
    render(<MemoryRouter><Orders mode="warehouse" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: /North Star Retail/ }));
    const dialog = within(await screen.findByRole("dialog"));
    const selector = dialog.getByRole("combobox", { name: "Company sales order delivered" });
    const complete = dialog.getByRole("button", { name: /Complete Delivery/ });
    expect(complete).toBeDisabled();
    expect(dialog.queryByRole("option", { name: "All companies on this route" })).not.toBeInTheDocument();
    fireEvent.change(selector, { target: { value: jain.id } });
    await waitFor(() => expect(complete).toBeEnabled());
    fireEvent.click(complete);
    await waitFor(() => expect(mocks.deliverWarehouseOrder).toHaveBeenCalledWith(
      order.id, "photo", [{ orderItemId: "line-1", qtyDelivered: 3 }], undefined, undefined, jain.id,
    ));
    expect(selector).toHaveValue(padam.id);
    fireEvent.click(await dialog.findByRole("button", { name: /Download Jain Traders · JT-12/ }));
    expect(mocks.downloadWarehouseOrderInvoicePdf).toHaveBeenCalledWith(order.id, jainInvoice.id, "JT-12");
  });

  it("opens a confirmed order with its line items and packing action", async () => {
    render(<MemoryRouter><Orders mode="warehouse" /></MemoryRouter>);

    expect(await screen.findByRole("heading", { name: "Warehouse orders" })).toBeInTheDocument();
    expect((await screen.findAllByText("North Star Retail")).length).toBeGreaterThan(0);

    // Clicking the order opens the pop-up modal
    fireEvent.click(await screen.findByRole("button", { name: /North Star Retail/ }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Toor Dal")).toBeInTheDocument();
    expect(within(dialog).getByText(/3 (cases|bags|boxes)/i)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /All items validated/ })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Order Rejected/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve|Assign route|Capture delivery|Put on hold/ })).not.toBeInTheDocument();
    expect(mocks.warehouseOrders).toHaveBeenCalledWith("all", "all");
  });

  it("uses the existing pack action and refreshes the shared order state", async () => {
    mocks.packWarehouseOrder.mockImplementation(async () => {
      const packed = { ...order, status: "packed" };
      mocks.warehouseOrders.mockResolvedValue({ orders: [packed] });
      mocks.warehouseOrder.mockResolvedValue({ order: packed });
      return { order: packed };
    });
    render(<MemoryRouter><Orders mode="warehouse" /></MemoryRouter>);

    fireEvent.click(await screen.findByRole("button", { name: /North Star Retail/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /All items validated/ }));

    await waitFor(() => expect(mocks.packWarehouseOrder).toHaveBeenCalledWith(order.id));
    expect(await screen.findByText(/Sales Order Created & Marked as Packed/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve|Reject|Assign route|Capture delivery/ })).not.toBeInTheDocument();
  });

  it("filters the queue by supported warehouse states", async () => {
    render(<MemoryRouter><Orders mode="warehouse" /></MemoryRouter>);
    fireEvent.click(within(screen.getByRole("group", { name: "Order status filter tabs" }))
      .getByRole("button", { name: "3. SALES ORDERS CREATED" }));
    await waitFor(() => expect(mocks.warehouseOrders).toHaveBeenCalledWith("packed", expect.anything()));
  });

  it("opens and closes the fulfillment checklist pop-up modal", async () => {
    render(<MemoryRouter><Orders mode="warehouse" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: /North Star Retail/ }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText("North Star Retail")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps KPI metrics, pipeline totals, and pending queue counts stable when switching tabs", async () => {
    const confirmedOrder = {
      id: "order-1",
      status: "confirmed",
      createdAt: new Date().toISOString(),
      retailer: { id: "ret-1", name: "Alpha Store" },
      items: [{ id: "l-1", qtyOrdered: 2, variant: { unitSize: "1 kg", unit: "case", unitsPerCase: 10, product: { name: "Oil" } } }],
    };
    const deliveredOrder1 = {
      id: "order-2",
      status: "delivered",
      createdAt: new Date().toISOString(),
      retailer: { id: "ret-2", name: "Beta Store" },
      items: [{ id: "l-2", qtyOrdered: 1, variant: { unitSize: "1 kg", unit: "case", unitsPerCase: 10, product: { name: "Atta" } } }],
    };
    const deliveredOrder2 = {
      id: "order-3",
      status: "delivered",
      createdAt: new Date().toISOString(),
      retailer: { id: "ret-3", name: "Gamma Store" },
      items: [{ id: "l-3", qtyOrdered: 1, variant: { unitSize: "1 kg", unit: "case", unitsPerCase: 10, product: { name: "Dal" } } }],
    };

    const allPipeline = [confirmedOrder, deliveredOrder1, deliveredOrder2];

    mocks.warehouseOrders.mockImplementation(async (status?: string) => {
      if (status === "all") return { orders: allPipeline };
      if (status === "confirmed") return { orders: [confirmedOrder] };
      if (status === "packed") return { orders: [] };
      if (status === "delivered") return { orders: [deliveredOrder1, deliveredOrder2] };
      return { orders: [confirmedOrder] };
    });

    render(<MemoryRouter><Orders mode="warehouse" /></MemoryRouter>);

    // On initial render ("all"):
    expect(await screen.findByText("Alpha Store")).toBeInTheDocument();
    const queueBadge = document.querySelector(".warehouse-queue-count strong");
    expect(queueBadge?.textContent).toBe("1");
    expect(document.querySelector(".kpi-total .warehouse-kpi-value")?.textContent).toBe("3");
    expect(document.querySelector(".kpi-confirmed .warehouse-kpi-value")?.textContent).toBe("1");
    expect(document.querySelector(".kpi-packed .warehouse-kpi-value")?.textContent).toBe("0");
    expect(document.querySelector(".kpi-delivered .warehouse-kpi-value")?.textContent).toBe("2");

    const tabs = within(screen.getByRole("group", { name: "Order status filter tabs" }));
    fireEvent.click(tabs.getByRole("button", { name: "3. SALES ORDERS CREATED" }));
    await waitFor(() => {
      expect(queueBadge?.textContent).toBe("1");
    });
    // Total pipeline and delivered remain unchanged!
    expect(document.querySelector(".kpi-total .warehouse-kpi-value")?.textContent).toBe("3");
    expect(document.querySelector(".kpi-delivered .warehouse-kpi-value")?.textContent).toBe("2");
    expect(document.querySelector(".kpi-confirmed .warehouse-kpi-value")?.textContent).toBe("1");
    expect(document.querySelector(".kpi-packed .warehouse-kpi-value")?.textContent).toBe("0");

    fireEvent.click(tabs.getByRole("button", { name: "5. INVOICES" }));
    await waitFor(() => {
      expect(document.querySelector(".kpi-total .warehouse-kpi-value")?.textContent).toBe("3");
    });
    expect(queueBadge?.textContent).toBe("1");
    expect(document.querySelector(".kpi-delivered .warehouse-kpi-value")?.textContent).toBe("2");

    fireEvent.click(tabs.getByRole("button", { name: "1. TOTAL ORDERS" }));
    await waitFor(() => {
      expect(document.querySelector(".kpi-total .warehouse-kpi-value")?.textContent).toBe("3");
    });
    expect(queueBadge?.textContent).toBe("1");
    expect(document.querySelector(".kpi-delivered .warehouse-kpi-value")?.textContent).toBe("2");
  });
});
