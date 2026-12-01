import React, { useCallback, useEffect, useRef, useState } from "react";
import CommercialBreakdown from "../components/CommercialBreakdown";
import {
  AppState,
  AppStateStatus,
  View,
  Text,
  TextInput,
  ScrollView,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  Alert,
} from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import { Ionicons, Feather, MaterialCommunityIcons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useCart } from "../context/CartContext";
import { api, ApiError } from "../api/client";
import { colors, radius, spacing, inr, tabBarContentSpace } from "../theme";
import { ScreenHeader, QtyStepper, EmptyState, SectionTitle } from "../components/ui";
import { useLanguage } from "../i18n/LanguageContext";
import { canSubmitQuote, classifyQuoteRefresh } from "../lib/commercialQuoteState";
import { commercialTaxPresentation } from "../lib/commercialTaxPresentation";
import { friendlyErrorMessage } from "../lib/friendlyErrors";
import { evaluateCoupon, type CouponDefinition } from "../lib/couponEngine";

export default function CartScreen({ navigation }: any) {
  const insets = useSafeAreaInsets();
  const { lines, updateQty, clear, total, reconcile, staleNotice, dismissStaleNotice } = useCart();
  const { t, language } = useLanguage();
  const [placing, setPlacing] = useState(false);
  const [quote,setQuote]=useState<any>(null);
  const [schemePreview,setSchemePreview]=useState<any | null>(null);
  const [quoteReady,setQuoteReady]=useState(false);
  const [quoteError,setQuoteError]=useState("");
  const [quoteAttempt,setQuoteAttempt]=useState(0);
  const [refreshingQuote,setRefreshingQuote]=useState(false);
  const [couponInput, setCouponInput] = useState("");
  const [appliedCoupon, setAppliedCoupon] = useState<CouponDefinition | null>(null);
  const [couponDiscount, setCouponDiscount] = useState(0);
  const [couponError, setCouponError] = useState("");
  const [dispatchDateOption, setDispatchDateOption] = useState<"any" | "today" | "tomorrow" | "in_2_days" | "in_3_days">("any");
  const [transportName, setTransportName] = useState("");
  const [remarks, setRemarks] = useState("");
  const quoteRef=useRef<any>(null);
  const refreshInFlight=useRef(false);
  const appState=useRef<AppStateStatus>(AppState.currentState);
  const basket=JSON.stringify(lines.map(l=>({variantId:l.variantId,qty:l.qty})));

  const getSelectedDispatchDate = () => {
    if (dispatchDateOption === "any") return null;
    const d = new Date();
    if (dispatchDateOption === "tomorrow") d.setDate(d.getDate() + 1);
    else if (dispatchDateOption === "in_2_days") d.setDate(d.getDate() + 2);
    else if (dispatchDateOption === "in_3_days") d.setDate(d.getDate() + 3);
    return d.toISOString();
  };

  const applyQuote=useCallback((nextQuote:any)=>{
    quoteRef.current=nextQuote;
    setQuote(nextQuote);
    setQuoteReady(true);
    setQuoteError("");
  },[]);
  useEffect(()=>{let active=true;quoteRef.current=null;setQuoteReady(false);setQuote(null);setSchemePreview(null);setQuoteError("");
    const parsedBasket=JSON.parse(basket);
    if(lines.length) api.commercialQuote(parsedBasket).then(r=>{
      if(!active) return;
      applyQuote(r.quote);
      setSchemePreview(r.quote?.acceptedAt ? null : r.schemePreview ?? null);
    }).catch((error: unknown) => {
      if (!active) return;
      if (error instanceof ApiError) {
        const code = error.body?.error;
        const productName = typeof error.body?.details?.productName === "string" ? error.body.details.productName : undefined;
        if (code === "ROUTING_DESTINATION_REQUIRED") {
          const field = error.body?.details?.field;
          const missing = field === "deliveryCity" ? "verified delivery city"
            : field === "deliveryAddress" ? "delivery address" : "delivery details";
          setQuoteError(`Ask your Gagan sales rep to update your ${missing}. Then tap Retry pricing here.`);
        } else if (code === "ROUTING_CLASS_REQUIRED" || code === "ROUTING_CLASS_INVALID" || code === "ROUTING_DATA_NOT_READY" || code === "sku_commercial_configuration_required") {
          setQuoteError(`${productName ? `${productName}: ` : ""}Product billing setup needs admin attention (${code}).`);
        } else if (code === "sku_price_required") {
          setQuoteError(`${productName ? `${productName}: ` : ""}No price configured for your account tier.`);
        } else if (code === "catalog_item_not_orderable") {
          setQuoteError("One or more items in your cart are currently unavailable.");
        } else {
          setQuoteError(code ? `Pricing error (${code}). Tap Retry pricing.` : "Unable to price this basket. Tap Retry pricing.");
        }
      } else {
        setQuoteError("Unable to price this basket. Retry when connected.");
      }
    });
    return ()=>{active=false;};
  },[applyQuote,basket,lines.length,quoteAttempt]);
  const refreshQuote=useCallback(async({silent=false}:{silent?:boolean}={})=>{
    const currentQuote=quoteRef.current;
    if(!currentQuote || refreshInFlight.current) return "noop";
    refreshInFlight.current=true;
    setRefreshingQuote(true);
    try {
      const r=await api.refreshCommercialQuote(currentQuote.id);
      if(quoteRef.current?.id!==currentQuote.id) return "stale";
      const classification=classifyQuoteRefresh(r.quote);
      if(classification.kind==="accepted"){
        applyQuote(r.quote);
        setSchemePreview(null);
        if(!silent) Alert.alert("Order already placed","Open order history before starting another checkout.");
        return "accepted";
      }
      if(classification.kind==="expired"){
        quoteRef.current=null;
        setQuote(null);
        setQuoteReady(false);
        setSchemePreview(null);
        setQuoteAttempt(a=>a+1);
        if(!silent) Alert.alert("Quote expired","We’re refreshing the order total.");
        return "expired";
      }
      applyQuote(r.quote);
      setSchemePreview(r.schemePreview ?? null);
      return "updated";
    }catch{
      if(quoteRef.current?.id===currentQuote.id) setSchemePreview(null);
      if(!silent) Alert.alert("Could not refresh quote","Your existing quote and cart are preserved. Retry when connected.");
      return "failed";
    }finally{
      refreshInFlight.current=false;
      setRefreshingQuote(false);
    }
  },[applyQuote]);
  useFocusEffect(useCallback(() => {
    if (!quoteReady || quote?.acceptedAt || !lines.length) return;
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
        const response = await api.schemePreview(JSON.parse(basket));
        if (active && !quoteRef.current?.acceptedAt) setSchemePreview(response.schemePreview ?? null);
      } catch {
        if (active) setSchemePreview(null);
      } finally {
        checking = false;
      }
    }, 30_000);
    return () => { active = false; clearInterval(interval); };
  }, [basket, lines.length, quote?.acceptedAt, quoteReady, refreshQuote]));
  const checkoutKey = useRef<string | null>(null);
  const submitting = useRef(false);
  const [credit, setCredit] = useState<any>(null);
  const [config, setConfig] = useState<any>({ freeDeliveryThreshold: 0, minOrderValue: 0 });

  // Credit and thresholds are read fresh on focus — an admin may have changed
  // the limit, or another order may have consumed headroom since last visit.
  useFocusEffect(
    useCallback(() => {
      void refreshQuote({silent:true});
      api
        .getHome()
        .then((res) => {
          setCredit(res.credit);
          setConfig(res.config);
        })
        .catch(() => setCredit(null));
    }, [refreshQuote])
  );

  useEffect(()=>{
    const subscription=AppState.addEventListener("change",(nextState)=>{
      const wasAway=appState.current==="background" || appState.current==="inactive";
      appState.current=nextState;
      if(wasAway && nextState==="active") void refreshQuote({silent:true});
    });
    return ()=>subscription.remove();
  },[refreshQuote]);

  const payable = quote ? Number(quote.snapshot.total) : total;
  const quoteTax = commercialTaxPresentation(quote?.snapshot);
  const cartCount = lines.reduce((count, line) => count + line.qty, 0);
  const tabBarSpace = tabBarContentSpace(0, insets.bottom);
  const belowMin = payable > 0 && payable < (config.minOrderValue ?? 0);
  const canCheckout = canSubmitQuote({lineCount:lines.length,quoteReady,placing,belowMinimum:belowMin,quote});

  const couponsUnavailable = Boolean(quote?.snapshot?.routing);
  const canApplyCoupon = quoteReady && !couponsUnavailable && !quote?.acceptedAt;

  const applyCouponCode = () => {
    setCouponError("");
    const trimmed = couponInput.trim();
    if (!trimmed || !canApplyCoupon) return;
    const res = evaluateCoupon(trimmed, payable);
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
      const res = evaluateCoupon(appliedCoupon.code, payable);
      if (res.valid) {
        setCouponDiscount(res.discountAmount);
      } else {
        removeCoupon();
      }
    }
  }, [payable, appliedCoupon?.code, couponsUnavailable, quoteReady]);

  const finalPayable = Math.max(0, payable - (canApplyCoupon ? couponDiscount : 0));

  const handleCheckout = async () => {
    if (submitting.current || !canCheckout) return;
    submitting.current = true;
    setPlacing(true);
    try {
      // A database reset, SAP sync, or admin price edit can leave an old
      // AsyncStorage cart with variant IDs that no longer exist. Reconcile
      // immediately before checkout so the API never receives stale lines.
      const freshLines = await reconcile();
      const cartChanged =
        freshLines.length !== lines.length ||
        freshLines.some((fresh, index) => {
          const previous = lines[index];
          return (
            !previous ||
            fresh.variantId !== previous.variantId ||
            fresh.unitPrice !== previous.unitPrice ||
            fresh.qty !== previous.qty
          );
        });
      if (cartChanged) {
        Alert.alert("Cart updated", "Some saved items or prices changed. Please review the cart and try again.");
        return;
      }
      checkoutKey.current ??= `checkout-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const res = await api.createOrder(
        freshLines.map((l) => ({ variantId: l.variantId, qty: l.qty })),
        checkoutKey.current,
        quote ? {quoteId:quote.id,revision:quote.revision}:undefined,
        canApplyCoupon ? appliedCoupon?.code : undefined,
        {
          dispatchDate: getSelectedDispatchDate(),
          transportName: transportName.trim() || null,
          remarks: remarks.trim() || null,
        }
      );
      clear();
      checkoutKey.current = null;
      navigation.navigate("OrderConfirmation", { order: res.order });
    } catch (e) {
      if (e instanceof ApiError && e.body?.error === "idempotency_key_conflict") {
        Alert.alert("Check your previous order", "This checkout was already used for a different basket. Check order history before placing another order.",
          [{ text: "View orders", onPress: () => navigation.navigate("Main", { screen: "Orders" }) }]);
      } else if (e instanceof ApiError && e.body?.error === "quote_changed_or_expired") {
        await refreshQuote({silent:true});
        Alert.alert("Quote updated","Review the updated company and total before placing the order.");
      } else if (e instanceof ApiError && (e.status === 402 || e.body?.error === "credit_blocked")) {
        Alert.alert(
          "Order needs review",
          "Please clear outstanding dues or contact your salesperson before placing this order."
        );
      } else {
        const friendly = friendlyErrorMessage(e, language);
        Alert.alert(friendly.title, friendly.message);
      }
      // An explicit validation rejection permits a corrected request. Unknown
      // outcomes retain their key so a lost response cannot create two orders.
      if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.body?.error !== "idempotency_key_conflict") checkoutKey.current = null;
    } finally {
      submitting.current = false;
      setPlacing(false);
    }
  };

  if (lines.length === 0) {
    return (
      <View style={styles.screen}>
        <ScreenHeader title={t("cart.title")} />
        {staleNotice ? (
          <TouchableOpacity style={[styles.stale, { marginHorizontal: spacing.lg }]} onPress={dismissStaleNotice} accessibilityRole="button" accessibilityLabel="Dismiss saved cart update">
            <Ionicons name="information-circle" size={16} color="#8A6A12" />
            <Text style={styles.staleText}>{staleNotice}</Text>
            <Ionicons name="close" size={15} color="#8A6A12" />
          </TouchableOpacity>
        ) : null}
        <EmptyState
          icon="cart-outline"
          title={t("cart.emptyTitle")}
          body={t("cart.emptyBody")}
          actionLabel={t("tabs.products")}
          onAction={() => navigation.navigate("Products")}
        />
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <ScreenHeader
        title={t("cart.title")}
        subtitle={`${lines.length} line${lines.length === 1 ? "" : "s"}`}
        right={
          <TouchableOpacity onPress={clear} disabled={placing}>
            <Text style={styles.clear}>{t("cart.clear")}</Text>
          </TouchableOpacity>
        }
      />

      <ScrollView
        contentContainerStyle={{ padding: spacing.lg, paddingBottom: tabBarContentSpace(cartCount, insets.bottom) + 150 }}
        showsVerticalScrollIndicator={false}
      >
        {quoteError ? <><Text>{quoteError}</Text><TouchableOpacity accessibilityRole="button" style={{padding:16}} onPress={()=>setQuoteAttempt(a=>a+1)} disabled={placing}><Text>Retry pricing</Text></TouchableOpacity></> : null}
        {!quoteReady && !quoteError ? <ActivityIndicator accessibilityLabel="Pricing basket" /> : null}
        {quote ? <>
          <View style={styles.quoteStatus}>
            <View style={styles.quoteStatusCopy}>
              <Text style={styles.quoteStatusTitle}>{quote.acceptedAt ? "Order already placed" : "Ready to place order"}</Text>
              <Text style={styles.quoteStatusBody}>{refreshingQuote ? "Checking the latest quote…" : quote.freightConfirmedByStaffId ? "Confirmed freight is included below." : "Place the order to send it for approval. Freight is still unconfirmed."}</Text>
            </View>
            <TouchableOpacity accessibilityRole="button" accessibilityLabel="Refresh manager freight" style={styles.refreshButton} disabled={placing || refreshingQuote} onPress={()=>void refreshQuote()}>
              {refreshingQuote ? <ActivityIndicator size="small" color={colors.onDark} /> : <Feather name="refresh-cw" size={15} color={colors.onDark} />}
              <Text style={styles.refreshButtonText}>{refreshingQuote ? "Checking" : "Refresh"}</Text>
            </TouchableOpacity>
          </View>
          <CommercialBreakdown value={quote.snapshot}/>
        </> : null}
        {staleNotice && (
          <TouchableOpacity style={styles.stale} onPress={dismissStaleNotice}>
            <Ionicons name="information-circle" size={16} color="#8A6A12" />
            <Text style={styles.staleText}>{staleNotice}</Text>
            <Ionicons name="close" size={15} color="#8A6A12" />
          </TouchableOpacity>
        )}

        {(schemePreview?.unavailableRewards ?? []).map((reward: { schemeId: string; schemeName: string }) => (
          <View key={reward.schemeId} style={styles.couponCard}>
            <Text style={styles.schemeTitle}>{reward.schemeName}</Text>
            <Text>The free item is unavailable in the required pack size. You can continue with the paid items.</Text>
          </View>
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

        {lines.map((l) => (
          <View key={l.variantId} style={styles.line}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.lineName} numberOfLines={1}>
                {l.productName}
              </Text>
              <Text style={styles.linePack} numberOfLines={1}>
                {l.packSize}
              </Text>
              {!quote && <Text style={styles.lineRate}>{inr(l.unitPrice)} / case</Text>}
            </View>
            <View style={styles.lineRight}>
              <Text
                style={styles.lineTotal}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.7}
              >
                {quote ? "" : inr(l.unitPrice * l.qty)}
              </Text>
              <QtyStepper qty={l.qty} onChange={(next) => updateQty(l.variantId, next)} compact disabled={placing} />
            </View>
          </View>
        ))}

        {/* Coupon Card */}
        <View style={styles.couponCard}>
          <View style={styles.couponHeader}>
            <MaterialCommunityIcons name="ticket-percent-outline" size={18} color={colors.accentStrong} />
            <Text style={styles.couponTitle}>Have a coupon code?</Text>
          </View>

          {couponsUnavailable ? (
            <Text style={styles.couponErrorText}>Coupons are unavailable for this billing setup. You can place the order at the quoted total.</Text>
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
        </View>

        {/* Dispatch & Delivery Details (Points 2, 3, 4) */}
        <View style={styles.dispatchCard}>
          <View style={styles.dispatchHeader}>
            <Ionicons name="calendar-outline" size={18} color={colors.accentStrong} />
            <Text style={styles.dispatchTitle}>Dispatch & Delivery Options</Text>
          </View>

          {/* Point 2: Dispatch Date */}
          <View style={styles.inputGroup}>
            <Text style={styles.inputLabel}>📅 Preferred Dispatch / Delivery Date</Text>
            <Text style={styles.inputHint}>
              Select a delivery date. If no date is selected, the order can be delivered at any time (same day eligible).
            </Text>
            <View style={styles.chipsRow}>
              {[
                { key: "any", label: "Any time (Same day)" },
                { key: "today", label: "Today" },
                { key: "tomorrow", label: "Tomorrow" },
                { key: "in_2_days", label: "In 2 Days" },
                { key: "in_3_days", label: "In 3 Days" },
              ].map((opt) => (
                <TouchableOpacity
                  key={opt.key}
                  style={[styles.chip, dispatchDateOption === opt.key && styles.chipActive]}
                  onPress={() => setDispatchDateOption(opt.key as any)}
                  disabled={placing}
                >
                  <Text style={[styles.chipText, dispatchDateOption === opt.key && styles.chipTextActive]}>
                    {opt.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>

          {/* Point 4: Transport Name */}
          <View style={styles.inputGroup}>
            <Text style={styles.inputLabel}>🚚 Transport Name</Text>
            <Text style={styles.inputHint}>
              Preferred transport or carrier name.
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
              Instructions for the warehouse dispatch team.
            </Text>
            <TextInput
              style={[styles.textInput, styles.textArea]}
              placeholder="e.g. Deliver before 2 PM, call owner before loading..."
              placeholderTextColor={colors.inkMuted}
              value={remarks}
              onChangeText={setRemarks}
              multiline
              numberOfLines={3}
              editable={!placing}
            />
          </View>
        </View>

        {!quote && <SectionTitle>{t("cart.summary")}</SectionTitle>}
        {!quote && <View style={styles.summary}>
          <View style={styles.sumRow}>
            <Text style={styles.sumLabel}>{t("cart.subtotal")}</Text>
            <Text style={styles.sumValue}>{inr(total)}</Text>
          </View>
          {canApplyCoupon && couponDiscount > 0 && appliedCoupon && (
            <View style={styles.sumRow}>
              <Text style={[styles.sumLabel, { color: colors.greenDeep, fontWeight: "600" }]}>
                Coupon ({appliedCoupon.code})
              </Text>
              <Text style={[styles.sumValue, { color: colors.greenDeep, fontWeight: "700" }]}>
                -{inr(couponDiscount)}
              </Text>
            </View>
          )}
          <View style={styles.sumRow}>
            <Text style={styles.totalLabel}>Final Payable</Text>
            <Text
              style={styles.totalValue}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.7}
            >
              {inr(finalPayable)}
            </Text>
          </View>

          {config.freeDeliveryThreshold > 0 && total > 0 && total < config.freeDeliveryThreshold ? (
            <View style={styles.hint}>
              <Feather name="truck" size={13} color={colors.accentStrong} />
              <Text style={styles.hintText}>
                Typical free-delivery guidance is {inr(config.freeDeliveryThreshold)}. This catalogue subtotal is not a final payable; applicable tax and final charges are confirmed by the backend.
              </Text>
            </View>
          ) : null}
        </View>}


        {belowMin && (
          <View style={styles.warn}>
            <Ionicons name="alert-circle" size={15} color={colors.danger} />
            <Text style={styles.warnText}>
              Minimum order value is {inr(config.minOrderValue)}. Add {inr(config.minOrderValue - total)}{" "}
              more to check out.
            </Text>
          </View>
        )}

      </ScrollView>

      <View style={[styles.bar, { paddingBottom: tabBarSpace }]}>
        <View style={{ flex: 1 }}>
          <Text style={styles.barLabel}>{quote ? quoteTax.totalLabel : "Final Payable"}</Text>
          <Text style={styles.barValue}>{inr(finalPayable)}</Text>
        </View>
        <TouchableOpacity
          style={[styles.checkout, !canCheckout && styles.checkoutDisabled]}
          disabled={!canCheckout}
          onPress={handleCheckout}
        >
          {placing ? (
            <ActivityIndicator color={colors.onDark} />
          ) : (
            <>
              <Text style={styles.checkoutText}>{t("cart.placeOrder")}</Text>
              <Ionicons name="arrow-forward" size={16} color={colors.onDark} />
            </>
          )}
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  between: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  clear: { color: colors.danger, fontWeight: "700", fontSize: 13 },
  stale: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: colors.goldSoft,
    borderRadius: radius.sm,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  staleText: { flex: 1, fontSize: 12, color: "#8A6A12", fontWeight: "600", lineHeight: 17 },
  quoteStatus: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    backgroundColor: colors.surfaceAlt,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  quoteStatusCopy: { flex: 1, minWidth: 0 },
  quoteStatusTitle: { color: colors.ink, fontSize: 13, fontWeight: "700" },
  quoteStatusBody: { color: colors.inkMuted, fontSize: 11.5, lineHeight: 16, marginTop: 3 },
  refreshButton: {
    minHeight: 42,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: spacing.md,
    borderRadius: radius.sm,
    backgroundColor: colors.greenDeep,
  },
  refreshButtonText: { color: colors.onDark, fontSize: 12.5, fontWeight: "700" },

  line: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: spacing.md,
    gap: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  lineName: { fontSize: 15, fontWeight: "700", color: colors.ink },
  linePack: { fontSize: 11.5, color: colors.inkMuted, marginTop: 2 },
  lineRate: { fontSize: 11.5, color: colors.inkMuted, marginTop: 2 },
  lineRight: { alignItems: "flex-end", gap: spacing.sm },
  lineTotal: { fontSize: 15, fontWeight: "700", color: colors.ink, maxWidth: 110, textAlign: "right" },

  summary: {
    paddingBottom: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    marginBottom: spacing.md,
  },
  sumRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", marginBottom: spacing.sm, gap: spacing.md },
  sumLabel: { flex: 1, minWidth: 0, fontSize: 13.5, color: colors.inkMuted },
  sumValue: { flexShrink: 0, fontSize: 13.5, fontWeight: "600", color: colors.ink },
  totalLabel: { fontSize: 15, fontWeight: "700", color: colors.ink },
  totalValue: { fontSize: 18, fontWeight: "700", color: colors.ink, maxWidth: 140, textAlign: "right" },
  hint: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: spacing.sm,
  },
  hintText: { flex: 1, fontSize: 11.5, color: colors.accentStrong, fontWeight: "600" },

  creditBand: {
    paddingBottom: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    marginTop: spacing.sm,
  },
  creditLabel: { fontSize: 13, color: colors.inkMuted },
  creditValue: { fontSize: 15, fontWeight: "700", color: colors.ink, maxWidth: 140, textAlign: "right" },
  creditTrack: {
    height: 5,
    borderRadius: 3,
    backgroundColor: colors.track,
    overflow: "hidden",
    marginTop: spacing.md,
  },
  creditFill: { height: "100%", borderRadius: 3 },
  creditAfter: { fontSize: 11.5, color: colors.inkMuted, marginTop: spacing.sm },

  warn: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 7,
    backgroundColor: colors.dangerSoft,
    borderRadius: radius.sm,
    padding: spacing.md,
    marginTop: spacing.md,
  },
  warnText: { flex: 1, fontSize: 12, color: colors.danger, lineHeight: 17, fontWeight: "600" },

  bar: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  barLabel: { fontSize: 11.5, color: colors.inkMuted },
  barValue: { fontSize: 19, fontWeight: "700", color: colors.ink },
  checkout: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    backgroundColor: colors.greenDeep,
    borderRadius: radius.sm,
    paddingVertical: 14,
    paddingHorizontal: 22,
  },
  checkoutDisabled: { opacity: 0.4 },
  checkoutText: { color: colors.onDark, fontWeight: "700", fontSize: 14.5 },
  couponCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    marginTop: spacing.sm,
    marginBottom: spacing.md,
  },
  couponHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: spacing.sm,
  },
  couponTitle: {
    fontSize: 13,
    fontWeight: "700",
    color: colors.ink,
  },
  couponInputRow: {
    flexDirection: "row",
    gap: spacing.sm,
  },
  couponInput: {
    flex: 1,
    height: 40,
    backgroundColor: colors.surfaceAlt,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    fontSize: 13,
    fontWeight: "600",
    color: colors.ink,
  },
  applyBtn: {
    backgroundColor: colors.greenDeep,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.lg,
    justifyContent: "center",
    alignItems: "center",
  },
  applyBtnDisabled: {
    opacity: 0.5,
  },
  applyBtnText: {
    color: colors.onDark,
    fontSize: 13,
    fontWeight: "700",
  },
  couponAppliedRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    backgroundColor: "#F0FDF4",
    borderWidth: 1,
    borderColor: "#BBF7D0",
    borderRadius: radius.sm,
    padding: spacing.sm + 2,
  },
  couponAppliedCode: {
    fontSize: 14,
    fontWeight: "700",
    color: "#166534",
    letterSpacing: 0.5,
  },
  couponAppliedBadge: {
    fontSize: 10,
    fontWeight: "800",
    backgroundColor: "#DCFCE7",
    color: "#15803D",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  couponAppliedDesc: {
    fontSize: 11.5,
    color: "#15803D",
    marginTop: 2,
  },
  removeCouponBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  removeCouponText: {
    fontSize: 12,
    fontWeight: "700",
    color: colors.danger,
  },
  couponErrorText: {
    fontSize: 11.5,
    color: colors.danger,
    marginTop: 4,
    marginLeft: 2,
  },
  schemeCard: {
    backgroundColor: "#ECFDF5",
    borderWidth: 1.5,
    borderColor: "#6EE7B7",
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.md,
    gap: spacing.xs,
  },
  schemeTitle: { color: "#065F46", fontSize: 15, fontWeight: "800" },
  schemeSubtitle: { color: "#047857", fontSize: 12, marginTop: 2 },
  schemeBadge: { backgroundColor: "#059669", paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  schemeBadgeText: { color: "#FFFFFF", fontSize: 10.5, fontWeight: "800", letterSpacing: 0.5 },
  schemeNote: { color: "#065F46", fontSize: 11, fontStyle: "italic", marginTop: 4 },
  dispatchCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: spacing.lg,
    marginTop: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    gap: spacing.md,
  },
  dispatchHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  dispatchTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: colors.ink,
  },
  inputGroup: { gap: 4 },
  inputLabel: { color: colors.ink, fontSize: 12.5, fontWeight: "700" },
  inputHint: { color: colors.inkMuted, fontSize: 11, lineHeight: 15 },
  chipsRow: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 4 },
  chip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceAlt,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipActive: {
    backgroundColor: colors.green,
    borderColor: colors.green,
  },
  chipText: { fontSize: 11.5, fontWeight: "600", color: colors.ink },
  chipTextActive: { color: colors.onDark, fontWeight: "700" },
  textInput: {
    minHeight: 40,
    backgroundColor: colors.surfaceAlt,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    fontSize: 13,
    color: colors.ink,
  },
  textArea: {
    minHeight: 65,
    paddingTop: 8,
    textAlignVertical: "top",
  },
  quickChipsRow: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 4 },
  smallChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 4,
    backgroundColor: "#F1F5F9",
    borderWidth: 1,
    borderColor: "#CBD5E1",
  },
  smallChipText: { fontSize: 10.5, fontWeight: "600", color: "#334155" },
});
