import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import RetailerApprovals from "../RetailerApprovals";
import { api } from "../../api";

const { approveRetailerProposal, rejectRetailerProposal } = vi.hoisted(() => ({
  approveRetailerProposal: vi.fn().mockResolvedValue({}),
  rejectRetailerProposal: vi.fn().mockResolvedValue({}),
}));

vi.mock("../../api", () => ({
  ApiError: Error,
  api: {
    retailerProposals: vi.fn().mockResolvedValue({
      proposals: [
        {
          id: "proposal-1",
          businessName: "New Bharat Kirana",
          ownerName: "Suresh",
          phone: "9812345678",
          shopAddress: "44 Market Road, Pune",
          deliveryCity: "Pune",
          latitude: "18.5167000",
          longitude: "73.8562000",
          notes: "Buys weekly",
          status: "pending",
          submittedBy: { id: "s1", name: "Ravi Kumar" },
          orderIntents: [
            { id: "intent-1", items: [{ variantId: "sku-1", qty: 2 }] },
            { id: "intent-2", items: [{ variantId: "sku-2", qty: 1 }] },
          ],
        },
      ],
    }),
    tiers: vi.fn().mockResolvedValue({ tiers: [{ id: "tier-1", name: "Gold" }] }),
    approveRetailerProposal,
    rejectRetailerProposal,
  },
}));

describe("New retailer approvals", () => {
  it("shows the store, who proposed it and where it was pinned", async () => {
    render(<RetailerApprovals />);
    expect(await screen.findByText("New Bharat Kirana")).toBeInTheDocument();
    expect(screen.getByText("Ravi Kumar")).toBeInTheDocument();
    expect(screen.getByText("18.51670, 73.85620")).toBeInTheDocument();
  });

  it("shows pending unpriced demand without presenting it as an official order", async () => {
    render(<RetailerApprovals />);
    expect(await screen.findByText("New Bharat Kirana")).toBeInTheDocument();
    expect(screen.getByText("2 punched demands · unpriced until retailer approval")).toBeInTheDocument();
    expect(screen.queryByText(/GGN-/)).not.toBeInTheDocument();
  });

  it("admits the store to the customer master on approval", async () => {
    render(<RetailerApprovals />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(approveRetailerProposal).toHaveBeenCalledWith("proposal-1", undefined, undefined)
    );
    expect(
      await screen.findByText(/It starts at pending KYC/)
    ).toBeInTheDocument();
  });

  it("applies the tier the reviewer chose rather than the proposed one", async () => {
    render(<RetailerApprovals />);
    await screen.findByText("New Bharat Kirana");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "tier-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(approveRetailerProposal).toHaveBeenCalledWith("proposal-1", "tier-1", undefined)
    );
  });

  it("explains an API refusal in words a reviewer can act on", async () => {
    approveRetailerProposal.mockRejectedValueOnce(new Error("tier_required"));
    render(<RetailerApprovals />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(
      await screen.findByText(/Choose a tier to apply/)
    ).toBeInTheDocument();
  });

  it("refuses to reject without telling the salesperson why", async () => {
    render(<RetailerApprovals />);
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    expect(
      await screen.findByText("Give the salesperson a reason before rejecting.")
    ).toBeInTheDocument();
    expect(rejectRetailerProposal).not.toHaveBeenCalled();
  });

  it("rejects with the reason once one is given", async () => {
    render(<RetailerApprovals />);
    await screen.findByText("New Bharat Kirana");
    fireEvent.change(screen.getByPlaceholderText(/Already served/), {
      target: { value: "Already served under another account" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    await waitFor(() =>
      expect(rejectRetailerProposal).toHaveBeenCalledWith(
        "proposal-1",
        "Already served under another account"
      )
    );
  });

  it("renders the self-tutorial guide and allows toggling it", async () => {
    render(<RetailerApprovals />);
    expect(await screen.findByText(/Self-Tutorial: How to approve field stores/)).toBeInTheDocument();
    expect(screen.getByText(/1. Inspect Proposal/)).toBeInTheDocument();
    expect(screen.getByText(/3. Approve or Batch Approve/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Hide Tutorial" }));
    expect(screen.queryByText(/Self-Tutorial: How to approve field stores/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /How It Works/ }));
    expect(await screen.findByText(/Self-Tutorial: How to approve field stores/)).toBeInTheDocument();
  });

  it("filters proposals by salesperson pill", async () => {
    render(<RetailerApprovals />);
    const raviPill = await screen.findByRole("button", { name: /Ravi Kumar/ });
    expect(raviPill).toBeInTheDocument();
    fireEvent.click(raviPill);
    expect(await screen.findByText("New Bharat Kirana")).toBeInTheDocument();
  });

  it("lets the reviewer verify a missing shop city while approving an older proposal", async () => {
    vi.mocked(api.retailerProposals).mockResolvedValueOnce({ proposals: [{
      id: "legacy", businessName: "Older Store", shopAddress: "Main Market, Dewas", status: "pending",
    }] });
    render(<RetailerApprovals />);
    fireEvent.click(await screen.findByRole("button", { name: "Verify delivery city" }));
    const approval = screen.getByRole("button", { name: "Approve Store" });
    expect(approval).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Verified city of the shop address" }), { target: { value: "Dewas" } });
    fireEvent.click(approval);
    await waitFor(() => expect(approveRetailerProposal).toHaveBeenCalledWith("legacy", undefined, "Dewas"));
  });

  it("supports one-click batch approval for all visible pending stores", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<RetailerApprovals />);
    const batchButton = await screen.findByRole("button", { name: /Batch Approve Ready Stores/ });
    expect(batchButton).toBeInTheDocument();
    fireEvent.click(batchButton);

    await waitFor(() =>
      expect(approveRetailerProposal).toHaveBeenCalledWith("proposal-1", undefined)
    );
    expect(await screen.findByText(/Successfully approved all 1 stores/)).toBeInTheDocument();
  });
});
