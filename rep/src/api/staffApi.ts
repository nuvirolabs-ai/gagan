import type { SessionStore } from "../auth/sessionStore";
import type { SessionRequestOptions } from "../auth/sessionFetch";
import { localDayKey } from "../dateOnly";

export type ApiRequest = (path: string, options?: SessionRequestOptions, auth?: boolean) => Promise<any>;

export interface FieldCoordinates {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  devicePlatform?: string;
}

function rangeQuery(from?: string, to?: string) {
  const parts = [from ? `from=${from}` : null, to ? `to=${to}` : null].filter(Boolean);
  return parts.length ? `?${parts.join("&")}` : "";
}

export function createStaffApi(request: ApiRequest, store: SessionStore) {
  const post = (path: string, body?: unknown, auth = true) =>
    request(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }, auth);

  return {
    requestOtp: (phone: string) => post("/rep/auth/otp/request", { phone }, false),
    async verifyOtp(challengeId: string, phone: string, otp: string) {
      const result = await post("/rep/auth/otp/verify", { challengeId, phone, otp }, false);
      await store.save({ accessToken: result.accessToken, refreshToken: result.refreshToken });
      return result;
    },
    async verifyMsg91Token(accessToken: string, phone?: string) {
      const result = await post("/rep/auth/msg91/verify", { accessToken, phone }, false);
      await store.save({ accessToken: result.accessToken, refreshToken: result.refreshToken });
      return result;
    },
    async logout() {
      try { await post("/rep/auth/logout"); } finally { await store.clear(); }
    },
    requestStepUp: () => post("/rep/auth/step-up/request"),
    async completeStepUp(challengeId: string, otp: string) {
      const result = await post("/rep/auth/step-up", { challengeId, otp });
      const existing = await store.load();
      if (!existing || typeof result.accessToken !== "string") throw new Error("invalid_step_up_session");
      await store.save({ accessToken: result.accessToken, refreshToken: existing.refreshToken });
      return result;
    },
    me: () => request("/rep/me"),
    approvals: () => request("/rep/approvals"),
    approval: (id: string) => request(`/rep/approvals/${id}`),
    decideApproval: (id: string, result: "approved" | "rejected", reason?: string) =>
      post(`/rep/approvals/${id}/decision`, { result, reason }),
    raiseApprovalDispute: (id: string, writtenPosition: string) =>
      post(`/rep/approvals/${id}/disputes`, { writtenPosition }),
    resolveApprovalDispute: (id: string, outcome: "approved" | "rejected", resolution: string) =>
      post(`/rep/approval-disputes/${id}/resolve`, { outcome, resolution }),
    ratingProposals: () => request("/rep/credit/rating-proposals"),
    confirmRatingProposal: (id: string, reason: string) =>
      post(`/rep/credit/rating-proposals/${id}/confirm`, { reason }),
    retailers: () => request("/rep/retailers"),
    retailer: (id: string) => request(`/rep/retailers/${id}`),
    retailerSummary: (id: string) => request(`/rep/retailers/${id}/summary`),
    retailerVisits: (id: string) => request(`/rep/retailers/${id}/visits`),
    retailerLedger: (id: string, beforeSequence?: string) =>
      request(`/rep/retailers/${id}/ledger${beforeSequence ? `?beforeSequence=${encodeURIComponent(beforeSequence)}` : ""}`),
    startKyc: (retailerId: string) => post("/rep/kyc", { retailerId }),
    kycCase: (id: string) => request(`/rep/kyc/${id}`),
    uploadKycDocument: (caseId: string, body: { type: string; contentType: string; bodyBase64: string; checksum?: string }) => post(`/rep/kyc/${caseId}/documents`, body),
    submitKyc: (caseId: string) => post(`/rep/kyc/${caseId}/submit`),
    recoveryCases: () => request("/rep/recovery"),
    recoveryTimeline: (caseId: string) => request(`/rep/recovery/${caseId}`),
    recoveryLetter: (id: string) => request(`/rep/recovery/letters/${id}`),
    logRecoveryCall: (caseId: string, body: unknown) => post(`/rep/recovery/${caseId}/calls`, body),
    createRecoveryPromise: (caseId: string, body: unknown) => post(`/rep/recovery/${caseId}/promises`, body),
    setRecoveryPromiseStatus: (promiseId: string, status: "kept" | "missed") => post(`/rep/recovery/promises/${promiseId}/status`, { status }),
    catalogFor: (id: string) => request(`/rep/retailers/${id}/catalog`),
    commercialQuote: (retailerId: string, items: { variantId: string; qty: number }[],
      manualRates?: { variantId: string; rate: string }[]) =>
      post("/rep/commercial/quotes", { retailerId, items, ...(manualRates?.length ? { manualRates } : {}) }),
    schemePreview: (retailerId:string,items:{variantId:string;qty:number}[]) => post("/rep/commercial/scheme-preview",{retailerId,items}),
    refreshCommercialQuote: (id:string) => request(`/rep/commercial/quotes/${id}`),
    createOrder: (
      retailerId: string,
      items: { variantId: string; qty: number }[],
      idempotencyKey: string,
      commercial?: { quoteId: string; revision: number },
      couponCode?: string,
      options?: { dispatchDate?: string | null; remarks?: string | null; transportName?: string | null }
    ) =>
      request(
        "/rep/orders",
        {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey },
          body: JSON.stringify({
            retailerId,
            items,
            ...(commercial ? { commercial } : {}),
            ...(couponCode ? { couponCode } : {}),
            ...(options?.dispatchDate ? { dispatchDate: options.dispatchDate } : {}),
            ...(options?.remarks ? { remarks: options.remarks } : {}),
            ...(options?.transportName ? { transportName: options.transportName } : {}),
          }),
        }
      ),
    validateCoupon: (code: string, subtotal: number) =>
      post("/rep/orders/validate-coupon", { code, subtotal }),
    orders: () => request("/rep/orders"),
    order: (id: string) => request(`/rep/orders/${id}`),
    cancelOrder: (id: string) => post(`/rep/orders/${id}/cancel`),
    requestOrderCancellation: (id: string, reason: string) =>
      post(`/rep/orders/${id}/request-cancellation`, { reason }),
    commercialStatusOrder: (id: string) => request(`/rep/commercial-status/orders/${id}`),
    commercialStatusRetailer: (id: string) => request(`/rep/commercial-status/retailers/${id}`),
    requestRateApproval: (quoteId: string, reason?: string, reference?: string) => post(`/rep/commercial-status/quotes/${quoteId}/rate-approval`, { reason, reference }),
    requestOrderApproval: (orderId: string) => post(`/rep/commercial-status/orders/${orderId}/order-approval`),
    collectionRetailers: () => request("/rep/collections/assigned-retailers"),
    collectionInvoices:(retailerId:string)=>request(`/rep/collections/invoices/${retailerId}`),
    collectionSubmissions: () => request("/rep/collections"),
    submitCollection: (input: {
      invoiceScopeId?:string;jainAmount?:string;padamAmount?:string;
      retailerId: string;
      amount: number;
      method: "cash" | "cheque" | "neft" | "upi";
      reference?: string;
      notes?: string;
      idempotencyKey: string;
      evidence?: { contentType: string; bodyBase64: string; checksum?: string };
    }) => post("/rep/collections", input),
    confirmCollection: (id: string) => post(`/rep/collections/${id}/confirm`),
    rejectCollection: (id: string, reason: string) => post(`/rep/collections/${id}/reject`, { reason }),
    getLocation: (retailerId: string) => request(`/rep/retailers/${retailerId}/location`),
    captureLocation: (retailerId: string, body: { latitude: number; longitude: number; accuracyMeters: number; devicePlatform?: string }) => post(`/rep/retailers/${retailerId}/location/capture`, body),
    verifyLocation: (retailerId: string, body: { latitude: number; longitude: number; accuracyMeters: number; devicePlatform?: string }) => post(`/rep/retailers/${retailerId}/location/verify`, body),
    checkIn: (
      retailerId: string,
      body: {
        latitude: number;
        longitude: number;
        accuracyMeters: number;
        devicePlatform?: string;
        purpose?: string;
      }
    ) => post(`/rep/retailers/${retailerId}/check-in`, body),
    checkOut: (
      visitId: string,
      body: {
        latitude: number;
        longitude: number;
        accuracyMeters: number;
        devicePlatform?: string;
        outcome?: string;
        outcomes?: string[];
        notes?: string;
        followUpAt?: string;
        noOrderReason?: string;
      }
    ) => post(`/rep/visits/${visitId}/check-out`, body),
    visits: () => request("/rep/visits"),

    /* ------------------------------ the field day ----------------------------- */

    today: () => request("/rep/field/today"),
    startDay: (body: FieldCoordinates & { photo?: { contentType: string; bodyBase64: string } }) =>
      post("/rep/field/attendance/start", body),
    endDay: (body: FieldCoordinates & { photo?: { contentType: string; bodyBase64: string }; managerNote?: string }) =>
      post("/rep/field/attendance/end", body),
    salesKit: () => request("/rep/field/sales-kit"),
    schemes: (retailerId?: string) => request(`/rep/field/schemes${retailerId ? `?retailerId=${retailerId}` : ""}`),
    attendance: (from?: string, to?: string) =>
      request(`/rep/field/attendance${rangeQuery(from, to)}`),
    leaveRequests: () => request("/rep/field/leave"),
    requestLeave: (body: { fromDate: string; toDate: string; type: string; reason: string }) =>
      post("/rep/field/leave", body),
    cancelLeave: (id: string) => post(`/rep/field/leave/${id}/cancel`),

    route: (date = localDayKey()) => request(`/rep/field/route?date=${date}`),
    beatTemplates: () => request("/rep/field/beat-templates"),
    saveBeatTemplate: (body: { name: string; stops: Array<{ retailerId: string; purpose?: string; note?: string }> }) =>
      post("/rep/field/beat-templates", body),
    updateBeatTemplate: (id: string, body: { name: string; stops: Array<{ retailerId: string; purpose?: string; note?: string | null }> }) =>
      request(`/rep/field/beat-templates/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({
          ...body,
          stops: body.stops.map((stop) => ({ ...stop, note: stop.note ?? undefined })),
        }),
      }),
    routeHistory: (from?: string, to?: string) =>
      request(`/rep/field/route/history${rangeQuery(from, to)}`),
    skipRouteStop: (stopId: string, reason: string) =>
      post(`/rep/field/route/stops/${stopId}/skip`, { reason }),

    logActivity: (body: {
      retailerId: string;
      type: string;
      visitId?: string;
      notes?: string;
      followUpAt?: string;
      orderId?: string;
      occurredAt?: string;
      clientReference?: string;
    }) => post("/rep/field/activities", body),
    customerActivities: (retailerId: string) =>
      request(`/rep/field/activities?retailerId=${retailerId}`),
    marketingHistory: (retailerId: string) =>
      request(`/rep/field/retailers/${retailerId}/marketing-history`),
    startStoreExecution: (retailerId: string) => post(`/rep/field/retailers/${retailerId}/execution`),

    tasks: (retailerId?: string) => request(`/rep/field/tasks${retailerId ? `?retailerId=${encodeURIComponent(retailerId)}` : ""}`),
    setTaskStatus: (id: string, status: "in_progress" | "done", note?: string) =>
      post(`/rep/field/tasks/${id}/status`, { status, note }),
    taskEvidence: (id: string) => request(`/rep/field/tasks/${id}/evidence`),
    uploadTaskEvidence: (id: string, input: {
      contentType: string;
      bodyBase64: string;
      latitude?: number;
      longitude?: number;
      accuracyMeters?: number;
    }) => request(`/rep/field/tasks/${id}/evidence`, {
      method: "POST", body: JSON.stringify(input), timeoutMs: 60_000,
    }, true),

    trackingState: (permissionGranted: boolean) =>
      request(`/rep/field/tracking/state?permissionGranted=${permissionGranted ? "true" : "false"}`),
    sendPings: (pings: unknown[]) => post("/rep/field/tracking/pings", { pings }),

    expenses: () => request("/rep/field/expenses"),
    submitExpense: (body: {
      expenseDate: string;
      category: string;
      amount: number;
      description: string;
      receipt?: { contentType: string; bodyBase64: string };
    }) => post("/rep/field/expenses", body),

    issues: (retailerId?: string) =>
      request(`/rep/field/issues${retailerId ? `?retailerId=${retailerId}` : ""}`),
    updateIssue: (id: string, action: "resolve" | "withdraw", resolutionNote?: string) =>
      post(`/rep/field/issues/${id}/action`, { action, resolutionNote }),
    raiseIssue: (body: {
      retailerId: string;
      type: string;
      description: string;
      priority?: string;
      orderId?: string;
      visitId?: string;
    }) => post("/rep/field/issues", body),

    performance: (from?: string, to?: string) =>
      request(`/rep/field/performance${rangeQuery(from, to)}`),
    activityFeed: (from?: string, to?: string) =>
      request(`/rep/field/activity-feed${rangeQuery(from, to)}`),
    /* ------------------------ performance and intelligence ----------------------- */

    salesLeader: (staffId?: string) => request(`/rep/sales-leader${staffId ? `?salespersonId=${encodeURIComponent(staffId)}` : ""}`),
    teamOperations: (feedbackCursor?: string) =>
      request(`/rep/team/operations${feedbackCursor ? `?feedbackCursor=${encodeURIComponent(feedbackCursor)}` : ""}`),
    targets: () => request("/rep/performance/targets"),
    ranking: () => request("/rep/performance/ranking"),
    achievements: () => request("/rep/performance/achievements"),
    opportunities: (limit?: number) =>
      request(`/rep/intelligence/opportunities${limit ? `?limit=${limit}` : ""}`),
    retailerBaseline: (retailerId: string) =>
      request(`/rep/intelligence/retailers/${retailerId}/baseline`),

    /* ------------------------------ new retailers ------------------------------ */

    retailerProposals: () => request("/rep/retailer-proposals"),
    retailerProposalMetadata: () => request("/rep/retailer-proposals/form-metadata"),
    lookupRetailerPinCode: (pin: string) =>
      request(`/rep/retailer-proposals/pincode/${encodeURIComponent(pin)}`),
    translateRetailerHindi: (body: Record<string, unknown>) =>
      post("/rep/retailer-proposals/translate-hindi", body),
    sameCityRetailers: (city: string, q?: string) =>
      request(
        `/rep/retailer-proposals/city-retailers?city=${encodeURIComponent(city)}${
          q ? `&q=${encodeURIComponent(q)}` : ""
        }`
      ),
    proposalDemandCatalog: (proposalId: string) => request(`/rep/retailer-proposals/${proposalId}/catalog`),
    punchProposalOrderIntent: (proposalId: string, items: { variantId: string; qty: number }[], idempotencyKey: string) =>
      request(`/rep/retailer-proposals/${proposalId}/order-intents`, {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ items }),
      }),
    proposalOrderIntent: (id: string) => request(`/rep/retailer-proposal-order-intents/${id}`),
    convertProposalOrderIntent: (id: string, commercial?: { quoteId: string; revision: number },
      delivery?: { dispatchDate?: string; transportName?: string; remarks?: string }) =>
      post(`/rep/retailer-proposal-order-intents/${id}/convert`, { ...delivery, ...(commercial ? { commercial } : {}) }),
    proposeRetailer: (body: {
      businessName: string;
      groupName: string;
      ownerName: string;
      phone: string;
      telephone?: string;
      transporter: string;
      broker?: string;
      shopAddress: string;
      addressLine2?: string;
      beatName?: string;
      pinCode: string;
      tehsil: string;
      district: string;
      state: string;
      deliveryCity: string;
      shopDurationYears: number;
      gstin?: string;
      aadhaarNumber: string;
      aadhaarPhoto: { contentType: string; bodyBase64: string; checksum?: string };
      aadhaarPhotoBack: { contentType: string; bodyBase64: string; checksum?: string };
      paymentTerms: string;
      proposedCreditLimit?: number;
      grade: string;
      buyerCategory: string;
      buyerSubCategory?: string;
      remark?: string;
      upiId?: string;
      businessNameHi: string;
      transporterHi: string;
      shopAddressHi: string;
      addressLine2Hi?: string;
      beatNameHi?: string;
      deliveryCityHi: string;
      tehsilHi?: string;
      districtHi?: string;
      stateHi?: string;
      customLocationUsed?: boolean;
      references: Array<{
        existingRetailerId?: string | null;
        retailerName: string;
        ownerName?: string | null;
        phone?: string | null;
        shopAddress?: string | null;
        city: string;
        isExistingCustomer?: boolean;
        notes?: string | null;
      }>;
      latitude?: number;
      longitude?: number;
      accuracyMeters?: number;
      notes?: string;
    }) => post("/rep/retailer-proposals", body),
    withdrawRetailerProposal: (id: string) => post(`/rep/retailer-proposals/${id}/withdraw`),

    customerMap: (origin?: { latitude: number; longitude: number }) =>
      request(
        `/rep/field/customers/map${
          origin ? `?latitude=${origin.latitude}&longitude=${origin.longitude}` : ""
        }`
      ),

    /* -------------------------------- market surveys ------------------------------- */
    surveys: (retailerId?: string) => request(`/rep/surveys${retailerId ? `?retailerId=${retailerId}` : ""}`),
    survey: (id: string, retailerId?: string) => request(`/rep/surveys/${id}${retailerId ? `?retailerId=${retailerId}` : ""}`),
    submitSurvey: (id: string, body: { idempotencyKey: string; retailerId?: string; answers: Array<{ questionId: string; optionIds?: string[]; value?: string | number | boolean | null }> }) => post(`/rep/surveys/${id}/responses`, body),
  };
}
