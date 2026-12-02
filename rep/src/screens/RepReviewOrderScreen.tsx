import { DateField } from "../components/DateField";
import { localDayKey } from "../dateOnly";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { checkoutCommercialReference, openCreatedOrder } from "./sellingFlow";
import { Alert, AppState, AppStateStatus, ActivityIndicator, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";

import { ApiError, repApi } from "../api/repClient";
import { useRep } from "../context/RepContext";
import CommercialBreakdown from "../components/CommercialBreakdown";
import { commercialTaxPresentation } from "../lib/commercialTaxPresentation";
import { AppScreen, KeyboardSafeScrollView, PrimaryButton, SectionHeader, SecondaryButton, Surface } from "../components/ui";
import { haptic } from "../feedback/haptics";
import { canSubmitQuote, classifyQuoteRefresh } from "../lib/commercialQuoteState";
import { catalogGroups } from "../lib/catalogSelection";
import { colors, inr, spacing } from "../theme";
import { useLanguage } from "../i18n/LanguageContext";
import { friendlyErrorMessage } from "../lib/friendlyErrors";
import { evaluateCoupon, type CouponDefinition } from "../lib/couponEngine";
import VisitFeedbackModal from "../components/VisitFeedbackModal";

/**
 * The explicit review checkpoint for salesperson orders. Pricing, GST,
 * freight and entity ownership are shown from the backend commercial quote;
 * this screen only presents that snapshot and sends the canonical order
 * request once the salesperson confirms it.
 */
export default function RepReviewOrderScreen({ route, navigation }: any) {
  const { retailerId, retailerName, intentId } = route.params ?? {};
  const proposalDemandMode = Boolean(intentId);
  const { lines, cartTotal, clearCart } = useRep();
  const { t } = useLanguage();
  const [proposalIntent, setProposalIntent] = useState<any>(null);
  const [intentLoading, setIntentLoading] = useState(Boolean(intentId));
  const [standardPrices, setStandardPrices] = useState<Record<string, number>>({});
  const [quote, setQuote] = useState<any>(null);
  const [quoteReady, setQuoteReady] = useState(false);
  const [schemePreview, setSchemePreview] = useState<any | null>(null);
  const [manualRates, setManualRates] = useState<{ variantId: string; rate: string }[]>([]);
  const [rateDraft, setRateDraft] = useState<Record<string, string> | null>(null);
  const [rateError, setRateError] = useState("");
  const [quoteError, setQuoteError] = useState("");
  const [refreshingQuote, setRefreshingQuote] = useState(false);
  const [rateApprovalSubmitting, setRateApprovalSubmitting] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [couponInput, setCouponInput] = useState("");
  const [appliedCoupon, setAppliedCoupon] = useState<CouponDefinition | null>(null);
  const [couponDiscount, setCouponDiscount] = useState(0);
  const [couponError, setCouponError] = useState("");
  const [dispatchDate, setDispatchDate] = useState("");
  const [transportName, setTransportName] = useState("");
  const [remarks, setRemarks] = useState("");
  const [activeVisitId, setActiveVisitId] = useState<string | null>(route.params?.visitId ?? null);
  const [pendingOrderResult, setPendingOrderResult] = useState<any | null>(null);
  const [showVisitFeedback, setShowVisitFeedback] = useState(false);

  useEffect(() => {
    if (!activeVisitId && retailerId) {
      repApi.visits().then(res => {
        const active = (res.visits ?? []).find((v: any) => v.retailerId === retailerId && !v.checkedOutAt);
        if (active) setActiveVisitId(active.id);
      }).catch(() => {});
    }
  }, [retailerId, activeVisitId]);
  const quoteRef = useRef<any>(null);
  const refreshInFlight = useRef(false);
  const quoteRequest = useRef(0);
  const checkoutKey = useRef<string | null>(null);
  const submitLock = useRef(false);
  const appState = useRef<AppStateStatus>(AppState.currentState);
  const replaceExpiredIntentQuote = useRef(false);
  const demandLines = (proposalIntent?.items ?? []).map((line: any) => ({
    variantId: line.variantId,
    productName: line.productName,
    packSize: `${line.unitSize} × ${line.unitsPerCase}`,
    qty: line.qty,
    unitPrice: 0,
  }));
  const activeLines = proposalDemandMode ? demandLines : lines;
  const displayLines = activeLines.map((line: any) => {
    const quoteLine = quote?.snapshot?.lines?.find((candidate: any) => candidate.variantId === line.variantId);
    const quoteCasePrice = quoteLine
      ? Number(quoteLine.rate) * (quoteLine.rateBasis === "quintal" ? Number(quoteLine.caseWeightKg) / 100 : 1)
      : undefined;
    return { ...line, unitPrice: quoteCasePrice ?? standardPrices[line.variantId] ?? line.unitPrice };
  });
  const displayTotal = proposalDemandMode
    ? displayLines.reduce((total: number, line: any) => total + line.unitPrice * line.qty, 0)
    : cartTotal;
  const quoteTotal = quote ? Number(quote.snapshot?.total) : undefined;
  const rawTotal = quoteTotal ?? displayTotal;


  const couponsUnavailable = Boolean(quote?.snapshot?.routing) || proposalDemandMode;
  const canApplyCoupon = quoteReady && !couponsUnavailable && !quote?.acceptedAt;
  const finalTotal = Math.max(0, rawTotal - (canApplyCoupon ? couponDiscount : 0));

  const applyCouponCode = () => {
    setCouponError("");
    const trimmed = couponInput.trim();
    if (!trimmed || !canApplyCoupon) return;
    const res = evaluateCoupon(trimmed, rawTotal);
    if (!res.valid) {
      setCouponError(res.friendlyMessage || "Invalid coupon code");
      return;
    }
    setAppliedCoupon(res.coupon!);
    setCouponDiscount(res.discountAmount);
    setCouponError("");
  };

  const removeCoupon = () => {
    setAppliedCoupon(null);
    setCouponDiscount(0);
    setCouponInput("");
    setCouponError("");
  };

  useEffect(() => {
    if (appliedCoupon && couponsUnavailable) {
      removeCoupon();
    } else if (appliedCoupon && quoteReady) {
      const res = evaluateCoupon(appliedCoupon.code, rawTotal);
      if (res.valid) {
        setCouponDiscount(res.discountAmount);
      } else {
        removeCoupon();
      }
    }
  }, [rawTotal, appliedCoupon?.code, couponsUnavailable, quoteReady]);

  const demandPricesReady = !proposalDemandMode || displayLines.every((line: any) => Number.isFinite(line.unitPrice) && line.unitPrice > 0);
  const basket = JSON.stringify(activeLines.map((line: any) => ({ variantId: line.variantId, qty: line.qty })));
  const basketRef = useRef(basket);
  basketRef.current = basket;

  const applyQuote = useCallback((nextQuote: any) => {
    quoteRef.current = nextQuote;
    setQuote(nextQuote);
    setQuoteReady(true);
    setQuoteError("");
  }, []);

  useEffect(() => {
    if (!intentId) return;
    let active = true;
    setIntentLoading(true);
    repApi.proposalOrderIntent(intentId)
      .then(({ intent: nextIntent }) => {
        if (!active) return;
        setProposalIntent(nextIntent);
        if (nextIntent.demandState !== "ready_for_official_order" && nextIntent.demandState !== "converted") {
          Alert.alert("Retailer approval required", "This demand can be converted only after the retailer is approved.", [
            { text: "OK", onPress: () => navigation.goBack() },
          ], { cancelable: false });
        }
      })
      .catch(() => {
        if (active) Alert.alert("Could not load punched demand", "Refresh the retailer request and try again.", [
          { text: "OK", onPress: () => navigation.goBack() },
        ], { cancelable: false });
      })
      .finally(() => { if (active) setIntentLoading(false); });
    return () => { active = false; };
  }, [intentId, navigation]);

  const requestQuote = useCallback(async () => {
    const requestId = ++quoteRequest.current;
    const requestedBasket = basket;
    const requestedItems = JSON.parse(requestedBasket);
    if (requestedItems.length === 0) return;
    quoteRef.current = null;
    setQuote(null);
    setSchemePreview(null);
    setQuoteReady(false);
    setQuoteError("");
    try {
      const pinnedQuoteId = proposalIntent?.conversionCommercialQuoteId;
      const result = pinnedQuoteId && !replaceExpiredIntentQuote.current
        ? await repApi.refreshCommercialQuote(pinnedQuoteId)
        : await repApi.commercialQuote(retailerId, requestedItems, manualRates.filter(rate =>
            requestedItems.some((item: { variantId: string }) => item.variantId === rate.variantId)));
      if (requestId !== quoteRequest.current || basketRef.current !== requestedBasket) return;
      applyQuote(result.quote);
      setSchemePreview(result.quote?.acceptedAt ? null : result.schemePreview ?? null);
      if (proposalDemandMode && !result.quote) {
        const catalog = await repApi.catalogFor(retailerId);
        if (requestId !== quoteRequest.current || basketRef.current !== requestedBasket) return;
        const prices: Record<string, number> = {};
        for (const group of catalogGroups(catalog)) {
          for (const sku of group.skus) if (sku.price != null) prices[sku.id] = Number(sku.price);
        }
        setStandardPrices(prices);
      }
      replaceExpiredIntentQuote.current = false;
    } catch (err) {
      if (requestId === quoteRequest.current && basketRef.current === requestedBasket) {
        if (err instanceof ApiError) {
          const code = err.body?.error;
          const productName = typeof err.body?.details?.productName === "string" ? err.body.details.productName : undefined;
          if (code === "ROUTING_DESTINATION_REQUIRED") {
            const field = err.body?.details?.field;
            const missing = field === "deliveryCity" ? "verified delivery city"
              : field === "deliveryAddress" ? "delivery address" : "delivery details";
            setQuoteError(`Ask an admin to update the retailer’s ${missing}. Then tap Retry pricing here.`);
          } else if (code === "ROUTING_CLASS_REQUIRED" || code === "ROUTING_CLASS_INVALID" || code === "ROUTING_DATA_NOT_READY" || code === "sku_commercial_configuration_required") {
            setQuoteError(`${productName ? `${productName}: ` : ""}Product billing/routing configuration is incomplete (${code}). Ask an admin to update it in Catalog.`);
          } else if (code === "sku_price_required") {
            setQuoteError(`${productName ? `${productName}: ` : ""}No tier price configured for this retailer (${code}).`);
          } else if (code === "catalog_item_not_orderable") {
            setQuoteError("One or more items in this basket are inactive or unavailable in the catalog.");
          } else {
            setQuoteError(code ? `Pricing error (${code}). Try pricing again.` : "Unable to price this basket. Try pricing again.");
          }
        } else {
          setQuoteError("Unable to price this basket. Retry when connected.");
        }
      }
    }
  }, [applyQuote, basket, manualRates, proposalDemandMode, proposalIntent?.conversionCommercialQuoteId, retailerId]);

  useEffect(() => {
    void requestQuote();
  }, [requestQuote]);

  const refreshQuote = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    const currentQuote = quoteRef.current;
    if (!currentQuote || refreshInFlight.current) return "noop";
    refreshInFlight.current = true;
    if (!silent) setRefreshingQuote(true);
    try {
      const result = await repApi.refreshCommercialQuote(currentQuote.id);
      if (quoteRef.current?.id !== currentQuote.id) return "stale";
      const classification = classifyQuoteRefresh(result.quote);
      if (classification.kind === "accepted") {
        applyQuote(result.quote);
        setSchemePreview(null);
        if (!silent && !proposalDemandMode) Alert.alert("Order already placed", "Check this retailer's recent orders before starting another checkout.");
        return "accepted";
      }
      if (classification.kind === "expired") {
        if (proposalDemandMode) replaceExpiredIntentQuote.current = true;
        void requestQuote();
        if (!silent) Alert.alert("Quote expired", "Review the fresh quote and ask the manager to confirm freight again.");
        return "expired";
      }
      applyQuote(result.quote);
      setSchemePreview(result.schemePreview ?? null);
      return "updated";
    } catch {
      if (quoteRef.current?.id === currentQuote.id) setSchemePreview(null);
      if (!silent) Alert.alert("Could not refresh quote", "Your basket is preserved. Retry when connected.");
      return "failed";
    } finally {
      refreshInFlight.current = false;
      if (!silent) setRefreshingQuote(false);
    }
  }, [applyQuote, proposalDemandMode, requestQuote]);

  useFocusEffect(useCallback(() => {
    if (quoteRef.current) void refreshQuote({ silent: true });
  }, [refreshQuote]));

  useFocusEffect(useCallback(() => {
    if (!quoteReady || quote?.acceptedAt || !activeLines.length) return;
    let active = true;
    let checking = false;
    const interval = setInterval(async () => {
      if (checking || AppState.currentState !== "active") return;
      if (quoteRef.current) {
        await refreshQuote({ silent: true });
        return;
      }
      checking = true;
      try {
        const result = await repApi.schemePreview(retailerId, JSON.parse(basket));
        if (active && basketRef.current === basket && !quoteRef.current?.acceptedAt) {
          setSchemePreview(result.schemePreview ?? null);
        }
      } catch {
        if (active && basketRef.current === basket) setSchemePreview(null);
      } finally {
        checking = false;
      }
    }, 30_000);
    return () => { active = false; clearInterval(interval); };
  }, [activeLines.length, basket, quote?.acceptedAt, quoteReady, refreshQuote, retailerId]));

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      const wasAway = appState.current === "background" || appState.current === "inactive";
      appState.current = nextState;
      if (wasAway && nextState === "active" && quoteRef.current) void refreshQuote({ silent: true });
    });
    return () => subscription.remove();
  }, [refreshQuote]);

  const sendRateForApproval = useCallback(async () => {
    if (!quote?.id || rateApprovalSubmitting) return;
    setRateApprovalSubmitting(true);
    try {
      await repApi.requestRateApproval(quote.id);
      Alert.alert("Rate sent for approval", "🍓 Rate Sent for Approval");
    } catch (error) {
      Alert.alert("Could not send rate", error instanceof Error ? error.message : "Please retry when connected.");
    } finally {
      setRateApprovalSubmitting(false);
    }
  }, [quote, rateApprovalSubmitting]);

  const submit = useCallback(async () => {
    if (submitLock.current || activeLines.length === 0) return;
    if (rateDraft) {
      Alert.alert("Finish editing rates", "Apply or cancel the rate changes before placing this order.");
      return;
    }
    if (proposalIntent?.demandState === "converted" && proposalIntent.convertedOrderId) {
      navigation.replace("OrderDetail", { orderId: proposalIntent.convertedOrderId });
      return;
    }
    const replayAcceptedConversion = proposalDemandMode
      && Boolean(proposalIntent?.conversionCommercialQuoteId)
      && Boolean(quote?.acceptedAt);
    const canSubmit = replayAcceptedConversion || canSubmitQuote({ lineCount: activeLines.length, quoteReady, placing, quote });
    if (!canSubmit) {
      Alert.alert("Quote needs attention", quoteError || "Wait for the manager-confirmed quote before placing this order.");
      return;
    }
    submitLock.current = true;
    setPlacing(true);
    try {
      let result: any;
      if (proposalDemandMode) {
        result = await repApi.convertProposalOrderIntent(intentId, checkoutCommercialReference(quote), {
          dispatchDate: dispatchDate || undefined,
          transportName: transportName.trim() || undefined,
          remarks: remarks.trim() || undefined,
        });
      } else {
        checkoutKey.current ??= `rep-checkout-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        result = await repApi.createOrder(
          retailerId,
          activeLines.map((line: any) => ({ variantId: line.variantId, qty: line.qty })),
          checkoutKey.current,
          checkoutCommercialReference(quote),
          canApplyCoupon ? appliedCoupon?.code : undefined,
          {
            dispatchDate: dispatchDate || null,
            transportName: transportName.trim() || null,
            remarks: remarks.trim() || null,
          }
        );
      }
      if (!result.order?.id) throw new Error("order_response_missing_id");
      if (!proposalDemandMode) clearCart();
      checkoutKey.current = null;
      haptic("success");
      if (activeVisitId) {
        setPendingOrderResult(result);
        setShowVisitFeedback(true);
      } else {
        openCreatedOrder(result, (screen, params) => navigation.replace(screen, params), openOrder => {
          Alert.alert("Order sent for approval", "You can track it in Orders.", [{ text: "View order", onPress: openOrder }], { cancelable: false });
        });
      }
    } catch (error) {
      if (error instanceof ApiError && error.body?.error === "idempotency_key_conflict") {
        Alert.alert("Check your previous order", "This checkout already belongs to another basket. Review this retailer's orders before submitting again.");
      } else if (error instanceof ApiError && error.body?.error === "quote_changed_or_expired") {
        await refreshQuote({ silent: true });
        Alert.alert("Quote updated", "Review the updated company and total before placing the order.");
      } else if (error instanceof ApiError && (error.status === 402 || error.body?.error === "credit_blocked")) {
        Alert.alert("Order needs review", `Please review ${retailerName}'s outstanding dues and commercial eligibility before placing this order.`);
      } else {
        const friendly = friendlyErrorMessage(error, "en");
        Alert.alert(friendly.title, friendly.message);
      }
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.body?.error !== "idempotency_key_conflict") checkoutKey.current = null;
    } finally {
      submitLock.current = false;
      setPlacing(false);
    }
  }, [activeLines, activeVisitId, appliedCoupon, canApplyCoupon, clearCart, intentId, navigation, proposalDemandMode, proposalIntent, quote, quoteError, quoteReady, rateDraft, refreshQuote, retailerId, retailerName, t, placing, dispatchDate, transportName, remarks]);

  const applyManualRates = () => {
    const rates = Object.entries(rateDraft ?? {}).flatMap(([variantId, input]) => {
      const rate = input.trim();
      return rate ? [{ variantId, rate }] : [];
    });
    if (rates.some(({ rate }) => !/^\d+(\.\d{1,2})?$/.test(rate) || Number(rate) <= 0 || Number(rate) > 9999999999.99)) {
      setRateError("Enter a rate greater than zero with up to two decimal places.");
      return;
    }
    setQuoteReady(false);
    setManualRates(rates);
    setRateDraft(null);
    setRateError("");
  };

  const handleFeedbackComplete = () => {
    setShowVisitFeedback(false);
    const orderResult = pendingOrderResult;
    setPendingOrderResult(null);
    if (orderResult) {
      openCreatedOrder(orderResult, (screen, params) => navigation.replace(screen, params), openOrder => {
        Alert.alert(
          "Order Sent & Visit Completed",
          "❤️ Sales Order Sent for Approval\n\nVisit has been marked complete.",
          [{ text: "View order", onPress: openOrder }],
          { cancelable: false }
        );
      });
    }
  };

  if (proposalDemandMode && intentLoading) {
    return <AppScreen><View style={styles.empty}><ActivityIndicator color={colors.blue} /></View></AppScreen>;
  }

  if (activeLines.length === 0) {
    return (
      <AppScreen>
        <View style={styles.empty}>
          <Text style={styles.emptyTitle}>Your order is empty</Text>
          <SecondaryButton label="Back to products" onPress={() => navigation.goBack()} />
        </View>
      </AppScreen>
    );
  }

  return (
    <AppScreen>
      <KeyboardSafeScrollView contentContainerStyle={styles.content}>
        <TouchableOpacity accessibilityRole="button" style={styles.back} onPress={() => navigation.goBack()} disabled={placing}>
          <Text style={styles.backText}>‹ Back to products</Text>
        </TouchableOpacity>
        <View style={styles.context}>
          <Text style={styles.kicker}>REVIEW ORDER</Text>
          <Text style={styles.title}>{retailerName ?? "Retailer"}</Text>
          <Text style={styles.muted}>{proposalDemandMode
            ? "This demand was punched before retailer approval. Confirm the current pricing and continue through the normal order checks."
            : "Check quantities and the manager-confirmed commercial quote before placing."}</Text>
        </View>

        {(schemePreview?.unavailableRewards ?? []).map((reward: { schemeId: string; schemeName: string }) => (
          <Surface key={reward.schemeId}>
            <Text style={styles.schemeTitle}>{reward.schemeName}</Text>
            <Text>The free item is unavailable in the required pack size. You can continue with the paid items.</Text>
          </Surface>
        ))}

        {((schemePreview?.freeItems?.length ?? 0) > 0 || (schemePreview?.appliedDiscounts?.length ?? 0) > 0) ? (
          <View style={styles.schemeCard}>
            {(schemePreview?.freeItems ?? []).map((fi: any, idx: number) => (
              <View key={`${fi.schemeId}-${idx}`} style={{ gap: 4, marginTop: idx > 0 ? 8 : 0 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                  <Text style={{ fontSize: 22 }}>🎉</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.schemeTitle}>{fi.schemeName || "Trade Scheme Applied"}</Text>
                    <Text style={styles.schemeSubtitle}>
                      Free: {fi.variantName} · {fi.packDescription}
                    </Text>
                  </View>
                  <View style={styles.schemeBadge}>
                    <Text style={styles.schemeBadgeText}>FREE</Text>
                  </View>
                </View>
                {fi.schemeDescription ? (
                  <Text style={styles.schemeNote}>{fi.schemeDescription}</Text>
                ) : null}
              </View>
            ))}
            {(schemePreview?.appliedDiscounts ?? []).map((disc: any, idx: number) => (
              <View key={`${disc.schemeId}-disc-${idx}`} style={{ flexDirection: "row", alignItems: "center", gap: 10, marginTop: 4 }}>
                <Text style={{ fontSize: 20 }}>🏷️</Text>
                <View style={{ flex: 1 }}>
                  <Text style={styles.schemeTitle}>{disc.schemeName}</Text>
                  <Text style={styles.schemeSubtitle}>Eligible benefit: {inr(disc.discountAmount)} off</Text>
                </View>
              </View>
            ))}
          </View>
        ) : null}

        <Surface>
          <SectionHeader title={`${activeLines.length} line${activeLines.length === 1 ? "" : "s"}`} />
          {displayLines.map((line: any, index: number) => (
            <View key={line.variantId} style={[styles.line, index > 0 && styles.divider]}>
              <View style={styles.lineNumber}><Text style={styles.lineNumberText}>{index + 1}</Text></View>
              <View style={styles.lineBody}>
                <Text style={styles.lineName}>{line.productName}</Text>
                <Text style={styles.meta}>{line.packSize} · Qty {line.qty}</Text>
              </View>
              <Text style={styles.lineAmount}>{line.unitPrice > 0 ? inr(line.unitPrice * line.qty) : "Price pending"}</Text>
            </View>
          ))}
        </Surface>

        {!proposalDemandMode && quote?.snapshot?.lines?.length > 0 && !quote.acceptedAt ? (
          <Surface>
            {rateDraft ? (
              <>
                <SectionHeader title="Manual product rates" />
                <Text style={styles.muted}>Enter the agreed rate before tax. Leave a field empty to use the catalogue rate.</Text>
                {quote.snapshot.lines.map((line: { variantId: string; productName: string; rate: string; rateBasis: string }) => {
                  const label = `${line.productName} · ₹ per ${line.rateBasis === "quintal" ? "quintal" : "case"}`;
                  return <View key={line.variantId} style={styles.inputGroup}>
                    <Text style={styles.inputLabel}>{label}</Text>
                    <TextInput
                      accessibilityLabel={label}
                      style={styles.textInput}
                      keyboardType="decimal-pad"
                      placeholder={String(line.rate)}
                      value={rateDraft[line.variantId] ?? ""}
                      onChangeText={value => setRateDraft(current => ({ ...current, [line.variantId]: value }))}
                      maxLength={13}
                    />
                  </View>;
                })}
                {rateError ? <Text accessibilityRole="alert" style={styles.error}>{rateError}</Text> : null}
                <PrimaryButton label="Apply rates" onPress={applyManualRates} />
                <SecondaryButton label="Cancel rate changes" onPress={() => { setRateDraft(null); setRateError(""); }} />
              </>
            ) : (
              <SecondaryButton label={quote.snapshot.manualRateByStaffId ? "Edit manual rates" : "Enter rates manually"}
                disabled={placing || !quoteReady}
                onPress={() => setRateDraft(Object.fromEntries(manualRates.map(({ variantId, rate }) => [variantId, rate])))} />
            )}
          </Surface>
        ) : null}

        <Surface style={styles.quoteSurface}>
          <View style={styles.quoteHeader}>
            <View style={styles.quoteCopy}>
              <Text style={styles.quoteTitle}>{quoteError ? "Pricing needs attention" : quote?.acceptedAt ? "Order already placed" : quote ? "Ready to place order" : quoteReady ? "Standard case pricing" : "Checking pricing"}</Text>
              {!quoteError ? <Text style={styles.muted}>{refreshingQuote ? "Checking the latest quote…" : quoteReady && !quote ? "Catalogue prices apply to this order." : quote && commercialTaxPresentation(quote.snapshot).pending ? "Final GST will be applied before invoicing." : quote?.freightConfirmedByStaffId ? "Confirmed freight is included below." : "You can place the order before freight is confirmed."}</Text> : null}
            </View>
            {quote ? <TouchableOpacity accessibilityRole="button" accessibilityLabel="Refresh manager freight" style={styles.refreshButton} disabled={placing || refreshingQuote} onPress={() => void refreshQuote()}>
              {refreshingQuote ? <ActivityIndicator size="small" color={colors.onDark} /> : <Text style={styles.refreshText}>Refresh</Text>}
            </TouchableOpacity> : null}
          </View>
          {!quoteReady && !quoteError ? <ActivityIndicator color={colors.blue} /> : null}
          {quoteError ? <>
            <Text style={styles.error}>{quoteError}</Text>
            <SecondaryButton label="Retry pricing" onPress={() => void requestQuote()} disabled={placing} />
          </> : null}
          {quote ? <CommercialBreakdown value={quote.snapshot} /> : quoteReady ? <Text style={styles.muted}>{proposalDemandMode && !demandPricesReady
            ? "Current retailer tier has no price for every punched item. Ask a manager to configure pricing before continuing."
            : `${proposalDemandMode ? "Current catalogue subtotal " : "Catalogue subtotal "}${inr(displayTotal)}`}</Text> : null}
          {quote && !quote.acceptedAt ? <TouchableOpacity accessibilityRole="button" style={styles.rateButton} disabled={rateApprovalSubmitting} onPress={() => void sendRateForApproval()}><Text style={styles.rateButtonText}>{rateApprovalSubmitting ? "Sending…" : "Request rate review (optional)"}</Text></TouchableOpacity> : null}
        </Surface>

        <Surface style={styles.couponSurface}>
          <SectionHeader title="Coupon Discount" />
          {couponsUnavailable ? (
            <Text style={styles.couponErrorText}>{proposalDemandMode ? "Coupons are unavailable on converted proposals." : "Coupons are unavailable for this billing setup. You can place the order at the quoted total."}</Text>
          ) : appliedCoupon && canApplyCoupon ? (
            <View style={styles.couponAppliedRow}>
              <View style={{ flex: 1 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text style={styles.couponAppliedCode}>{appliedCoupon.code}</Text>
                  <Text style={styles.couponAppliedBadge}>APPLIED</Text>
                </View>
                <Text style={styles.couponAppliedDesc}>{appliedCoupon.description}</Text>
              </View>
              <TouchableOpacity onPress={removeCoupon} style={styles.removeCouponBtn}>
                <Text style={styles.removeCouponText}>Remove</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View>
              <View style={styles.couponInputRow}>
                <TextInput
                  style={styles.couponInput}
                  placeholder="Enter code (e.g. WELCOME500)"
                  placeholderTextColor={colors.inkMuted}
                  value={couponInput}
                  onChangeText={(val) => {
                    setCouponInput(val.toUpperCase());
                    if (couponError) setCouponError("");
                  }}
                  autoCapitalize="characters"
                  editable={!placing && canApplyCoupon}
                />
                <TouchableOpacity
                  style={[styles.applyBtn, (!couponInput.trim() || !canApplyCoupon) && styles.applyBtnDisabled]}
                  disabled={!couponInput.trim() || placing || !canApplyCoupon}
                  onPress={applyCouponCode}
                >
                  <Text style={styles.applyBtnText}>Apply</Text>
                </TouchableOpacity>
              </View>
              {couponError ? <Text style={styles.couponErrorText}>{couponError}</Text> : null}
            </View>
          )}

          {canApplyCoupon && appliedCoupon && couponDiscount > 0 ? (
            <View style={styles.couponSummary}>
              <View style={styles.couponRow}>
                <Text style={styles.couponLabel}>Subtotal:</Text>
                <Text style={styles.couponVal}>{inr(rawTotal)}</Text>
              </View>
              <View style={styles.couponRow}>
                <Text style={[styles.couponLabel, { color: colors.greenDeep, fontWeight: "700" }]}>Discount ({appliedCoupon.code}):</Text>
                <Text style={[styles.couponVal, { color: colors.greenDeep, fontWeight: "700" }]}>-{inr(couponDiscount)}</Text>
              </View>
              <View style={[styles.couponRow, styles.couponTotalRow]}>
                <Text style={styles.couponTotalLabel}>Final Total:</Text>
                <Text style={styles.couponTotalVal}>{inr(finalTotal)}</Text>
              </View>
            </View>
          ) : null}
        </Surface>

        {/* Dispatch & Delivery Details (Points 2, 3, 4) */}
        <Surface style={styles.dispatchSurface}>
          <SectionHeader title="Dispatch & Delivery Details" />

          {/* Point 2: Dispatch Date */}
          <View style={styles.inputGroup}>
            <DateField label="Preferred delivery date" value={dispatchDate}
              onChange={setDispatchDate} minDate={localDayKey()} disabled={placing} />
            {dispatchDate ? (
              <TouchableOpacity accessibilityRole="button" disabled={placing} onPress={() => setDispatchDate("")} style={styles.clearDeliveryDate}>
                <Text style={styles.chipText}>Clear date</Text>
              </TouchableOpacity>
            ) : <Text style={styles.inputHint}>Any time, including today</Text>}
          </View>

          {/* Point 4: Transport Name */}
          <View style={styles.inputGroup}>
            <Text style={styles.inputLabel}>🚚 Transport Name</Text>
            <Text style={styles.inputHint}>
              Specify which transport or carrier should be used for dispatch.
            </Text>
            <TextInput
              style={styles.textInput}
              placeholder="e.g. VRL Logistics, TCI Express, Local Tempo..."
              placeholderTextColor={colors.inkMuted}
              value={transportName}
              onChangeText={setTransportName}
              editable={!placing}
            />
            <View style={styles.quickChipsRow}>
              {["VRL Logistics", "TCI Express", "Local Tempo", "Self Pickup"].map((name) => (
                <TouchableOpacity
                  key={name}
                  style={styles.smallChip}
                  onPress={() => setTransportName(name)}
                  disabled={placing}
                >
                  <Text style={styles.smallChipText}>{name}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>

          {/* Point 3: Remarks */}
          <View style={styles.inputGroup}>
            <Text style={styles.inputLabel}>💬 Remarks / Special Instructions</Text>
            <Text style={styles.inputHint}>
              Specific instructions for the dispatch team (visible on warehouse portal review).
            </Text>
            <TextInput
              style={[styles.textInput, styles.textArea]}
              placeholder="e.g. Deliver before 2 PM, call shop owner before loading..."
              placeholderTextColor={colors.inkMuted}
              value={remarks}
              onChangeText={setRemarks}
              multiline
              numberOfLines={3}
              editable={!placing}
            />
          </View>
        </Surface>

        <View style={styles.actions}>
          <SecondaryButton label="Back to products" onPress={() => navigation.goBack()} disabled={placing} />
          <PrimaryButton
            label={placing ? "Placing…" : proposalDemandMode ? "Complete order" : canApplyCoupon && appliedCoupon ? `Place order (${inr(finalTotal)})` : "Place order"}
            icon={placing ? undefined : "checkmark-circle-outline"}
            disabled={placing || !demandPricesReady || !(proposalDemandMode && proposalIntent?.conversionCommercialQuoteId && quote?.acceptedAt) && !canSubmitQuote({ lineCount: activeLines.length, quoteReady, placing, quote })}
            onPress={() => void submit()}
          />
        </View>
      </KeyboardSafeScrollView>

      {activeVisitId ? (
        <VisitFeedbackModal
          visible={showVisitFeedback}
          mode="order_placed"
          visitId={activeVisitId}
          retailerName={retailerName}
          allowSkip={true}
          onSuccess={handleFeedbackComplete}
        />
      ) : null}
    </AppScreen>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.xl, gap: spacing.section, paddingBottom: spacing.xxl },
  back: { minHeight: 40, justifyContent: "center" },
  backText: { color: colors.blueInk, fontSize: 14, fontWeight: "700" },
  context: { gap: spacing.xs },
  kicker: { color: colors.primary, fontSize: 10, fontWeight: "800", letterSpacing: 1 },
  title: { color: colors.ink, fontSize: 26, fontWeight: "700" },
  muted: { color: colors.inkMuted, fontSize: 13, lineHeight: 18 },
  line: { flexDirection: "row", alignItems: "center", gap: spacing.md, paddingVertical: spacing.md },
  divider: { borderTopWidth: 1, borderTopColor: colors.separator },
  lineNumber: { width: 30, height: 30, borderRadius: 999, backgroundColor: colors.primarySoft, alignItems: "center", justifyContent: "center" },
  lineNumberText: { color: colors.primary, fontWeight: "800", fontSize: 12 },
  lineBody: { flex: 1, minWidth: 0, gap: 2 },
  lineName: { color: colors.ink, fontSize: 15, fontWeight: "700" },
  meta: { color: colors.inkMuted, fontSize: 12, lineHeight: 17 },
  lineAmount: { color: colors.ink, fontSize: 14, fontWeight: "700" },
  quoteSurface: { gap: spacing.md },
  quoteHeader: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  quoteCopy: { flex: 1, minWidth: 0, gap: 3 },
  quoteTitle: { color: colors.ink, fontSize: 14, fontWeight: "700" },
  refreshButton: { minHeight: 42, minWidth: 76, paddingHorizontal: spacing.md, borderRadius: spacing.sm, backgroundColor: colors.greenDeep, alignItems: "center", justifyContent: "center" },
  refreshText: { color: colors.onDark, fontSize: 12.5, fontWeight: "700" },
  rateButton: { alignSelf: "flex-start", minHeight: 44, justifyContent: "center", paddingHorizontal: spacing.lg, borderRadius: spacing.md, backgroundColor: colors.navy },
  rateButtonText: { color: colors.onDark, fontSize: 13, fontWeight: "700" },
  error: { color: colors.danger, fontSize: 13, lineHeight: 18 },
  actions: { gap: spacing.sm },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", gap: spacing.md },
  emptyTitle: { color: colors.ink, fontSize: 18, fontWeight: "700" },
  couponSurface: { gap: spacing.sm },
  couponInputRow: { flexDirection: "row", gap: spacing.sm, marginTop: spacing.xs },
  couponInput: {
    flex: 1,
    minHeight: 44,
    backgroundColor: colors.surfaceAlt,
    borderRadius: spacing.sm,
    borderWidth: 1,
    borderColor: colors.separator,
    paddingHorizontal: spacing.md,
    fontSize: 14,
    fontWeight: "600",
    color: colors.ink,
  },
  applyBtn: {
    minHeight: 44,
    paddingHorizontal: spacing.lg,
    borderRadius: spacing.sm,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  applyBtnDisabled: { opacity: 0.5 },
  applyBtnText: { color: colors.onDark, fontSize: 13, fontWeight: "700" },
  couponAppliedRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    backgroundColor: "#F0FDF4",
    borderWidth: 1,
    borderColor: "#BBF7D0",
    borderRadius: spacing.sm,
    padding: spacing.md,
    marginTop: spacing.xs,
  },
  couponAppliedCode: { fontSize: 14, fontWeight: "700", color: "#166534", letterSpacing: 0.5 },
  couponAppliedBadge: { fontSize: 10, fontWeight: "800", backgroundColor: "#DCFCE7", color: "#15803D", paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 },
  couponAppliedDesc: { fontSize: 12, color: "#15803D", marginTop: 2 },
  removeCouponBtn: { paddingHorizontal: 8, paddingVertical: 4 },
  removeCouponText: { fontSize: 12, fontWeight: "700", color: colors.danger },
  couponSummary: { marginTop: spacing.md, paddingTop: spacing.sm, borderTopWidth: 1, borderTopColor: colors.separator, gap: spacing.xs },
  couponRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  couponLabel: { color: colors.inkMuted, fontSize: 13 },
  couponVal: { color: colors.ink, fontSize: 13, fontWeight: "600" },
  couponTotalRow: { marginTop: spacing.xs, paddingTop: spacing.xs, borderTopWidth: 1, borderTopColor: colors.separator },
  couponTotalLabel: { color: colors.ink, fontSize: 15, fontWeight: "700" },
  couponTotalVal: { color: colors.ink, fontSize: 16, fontWeight: "800" },
  couponErrorText: { color: colors.danger, fontSize: 12, marginTop: 4 },
  schemeCard: {
    backgroundColor: "#ECFDF5",
    borderWidth: 1.5,
    borderColor: "#6EE7B7",
    borderRadius: spacing.md,
    padding: spacing.md,
    gap: spacing.xs,
  },
  schemeTitle: { color: "#065F46", fontSize: 15, fontWeight: "800" },
  schemeSubtitle: { color: "#047857", fontSize: 12.5, marginTop: 2 },
  schemeBadge: { backgroundColor: "#059669", paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  schemeBadgeText: { color: "#FFFFFF", fontSize: 11, fontWeight: "800", letterSpacing: 0.5 },
  schemeNote: { color: "#065F46", fontSize: 11.5, fontStyle: "italic", marginTop: 4 },
  dispatchSurface: { gap: spacing.md },
  inputGroup: { gap: spacing.xs },
  inputLabel: { color: colors.ink, fontSize: 13, fontWeight: "700" },
  inputHint: { color: colors.inkMuted, fontSize: 11.5, lineHeight: 16 },
  clearDeliveryDate: { alignSelf: "flex-start", paddingVertical: 8 },
  chipText: { fontSize: 12, fontWeight: "600", color: colors.ink },
  textInput: {
    minHeight: 44,
    backgroundColor: colors.surfaceAlt,
    borderRadius: spacing.sm,
    borderWidth: 1,
    borderColor: colors.separator,
    paddingHorizontal: spacing.md,
    fontSize: 13.5,
    color: colors.ink,
  },
  textArea: {
    minHeight: 70,
    paddingTop: 10,
    textAlignVertical: "top",
  },
  quickChipsRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs, marginTop: 6 },
  smallChip: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 4,
    backgroundColor: "#F1F5F9",
    borderWidth: 1,
    borderColor: "#CBD5E1",
  },
  smallChipText: { fontSize: 11, fontWeight: "600", color: "#334155" },
});
