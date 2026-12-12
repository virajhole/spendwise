// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

vi.mock("../../lib/supabase", () => ({ isSupabaseConfigured: true, supabase: {} }));
vi.mock("../../auth/AuthProvider", () => ({
  useAuth: () => ({ user: { id: "me", email: "viraj@example.com", user_metadata: { full_name: "Viraj" } } }),
}));

const api = vi.hoisted(() => ({
  fetchSplits: vi.fn(),
  fetchFriends: vi.fn(),
  fetchInvites: vi.fn(),
  createSplit: vi.fn(),
  setSettled: vi.fn(),
  deleteSplit: vi.fn(),
  subscribeSplits: vi.fn(() => () => undefined),
}));
vi.mock("../../splitwise/api", async (importOriginal) => ({ ...(await importOriginal<object>()), ...api }));

import Splitwise from "../Splitwise";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false; };
});

const dinner = {
  id: "s1", createdBy: "me", description: "Dinner", amount: 500, spentOn: "2026-12-12", createdAt: "",
  members: [
    { id: "m1", splitId: "s1", userId: "me", inviteId: null, name: "Viraj", share: 250, isPayer: true, settledAt: "x" },
    { id: "m2", splitId: "s1", userId: null, inviteId: "inv1", name: "Arbaaz", share: 250, isPayer: false, settledAt: null },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  api.fetchSplits.mockResolvedValue([dinner]);
  api.fetchFriends.mockResolvedValue([]);
  api.fetchInvites.mockResolvedValue([{ id: "inv1", token: "tok-1", name: "Arbaaz", acceptedBy: null, createdAt: "" }]);
});

const renderPage = () => render(<MemoryRouter><Splitwise /></MemoryRouter>);

describe("Splitwise page", () => {
  it("shows a pending friend's balance with an invite link to resend", async () => {
    renderPage();
    const card = (await screen.findByRole("heading", { name: "Arbaaz" })).closest("article")!;
    expect(within(card).getByText("₹250")).toBeInTheDocument();
    expect(within(card).getByText(/invite pending/i)).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: /send invite link/i }));
    expect(await screen.findByText(/\/invite\/tok-1/)).toBeInTheDocument();
  });

  it("adds a split with a new person and offers their invite link", async () => {
    api.createSplit.mockResolvedValue({ id: "s2", invites: [{ name: "Rini", id: "inv2", token: "tok-2" }] });
    renderPage();
    await screen.findByRole("heading", { name: "Arbaaz" });
    fireEvent.click(screen.getByRole("button", { name: /add a split/i }));
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Cab" } });
    fireEvent.change(screen.getByLabelText(/bill total/i), { target: { value: "300" } });
    fireEvent.change(screen.getByPlaceholderText(/friend's name/i), { target: { value: "Rini" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Arbaaz (invited)" }));
    fireEvent.click(screen.getByRole("button", { name: /save split/i }));

    await waitFor(() => expect(api.createSplit).toHaveBeenCalled());
    expect(api.createSplit.mock.calls[0][0]).toMatchObject({
      description: "Cab", amount: 300, myName: "Viraj",
      members: [
        { name: "Viraj", share: 100, isPayer: true, isMe: true },
        { name: "Rini", share: 100, isPayer: false },
        { name: "Arbaaz", share: 100, isPayer: false, inviteId: "inv1" },
      ],
    });
    expect(await screen.findByText(/\/invite\/tok-2/)).toBeInTheDocument();
    expect(screen.getByText(/\/invite\/tok-1/)).toBeInTheDocument();
  });

  it("lists all friends under Paid by and adds the chosen payer to the split", async () => {
    api.fetchFriends.mockResolvedValue([{ friendId: "u-kishor", name: "Kishor" }]);
    api.createSplit.mockResolvedValue({ id: "s3", invites: [] });
    renderPage();
    await screen.findByRole("heading", { name: "Kishor" });
    fireEvent.click(screen.getByRole("button", { name: /add a split/i }));
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Movie" } });
    fireEvent.change(screen.getByLabelText(/bill total/i), { target: { value: "400" } });
    const paidBy = screen.getByLabelText(/paid by/i);
    expect(within(paidBy).getByRole("option", { name: "Kishor" })).toBeInTheDocument();
    expect(within(paidBy).getByRole("option", { name: "Arbaaz (invited)" })).toBeInTheDocument();
    fireEvent.change(paidBy, { target: { value: "u-kishor" } });
    expect(screen.getByRole("button", { name: "Remove Kishor" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /save split/i }));

    await waitFor(() => expect(api.createSplit).toHaveBeenCalled());
    expect(api.createSplit.mock.calls[0][0].members).toEqual([
      expect.objectContaining({ name: "Viraj", share: 200, isPayer: false, isMe: true }),
      expect.objectContaining({ name: "Kishor", share: 200, isPayer: true, friendId: "u-kishor" }),
    ]);
  });
});
