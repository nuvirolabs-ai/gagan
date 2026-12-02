import React, { useCallback, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import { repApi } from "../api/repClient";
import { AppScreen, ErrorState, SecondaryButton, Surface } from "../components/ui";
import { useRep } from "../context/RepContext";
import { formatOrderRef } from "../lib/orderRef";
import { colors, inr, spacing } from "../theme";

const sections = [
  ["retailers", "Retailers"],
  ["orders", "Orders"],
  ["issues", "Service issues"],
  ["feedback", "Retailer feedback"],
] as const;
type Section = typeof sections[number][0];
type Named = { name: string };
type TeamData = {
  retailers: { id: string; name: string; shopAddress: string; deliveryCity: string | null; salesRep: Named | null }[];
  orders: { id: string; orderNo: number; status: string; orderTotal: string; retailer: Named }[];
  issues: { id: string; status: string; description: string; retailer: Named; raisedBy: Named | null }[];
  feedback: { id: string; description: string; retailer: Named; salesRep: Named }[];
  nextCursor: string | null;
};
type Row = { id: string; title: string; detail: string; action?: () => void };

export default function TeamOperationsScreen({ navigation }: any) {
  const { staff } = useRep();
  const canOrder = staff?.workspaceMode === "sales_leader";
  const [section, setSection] = useState<Section>("retailers");
  const [data, setData] = useState<TeamData | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async (cursor?: string) => {
    setLoading(true);
    setFailed(false);
    try {
      const next: TeamData = await repApi.teamOperations(cursor);
      setData(previous => cursor && previous
        ? { ...next, feedback: [...previous.feedback, ...next.feedback.filter(entry => !previous.feedback.some(item => item.id === entry.id))] }
        : next);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);
  useFocusEffect(useCallback(() => { void load(); }, [load]));

  const rows: Record<Section, Row[]> = {
    retailers: (data?.retailers ?? []).map(row => ({
      id: row.id, title: row.name,
      detail: [row.salesRep?.name, row.shopAddress || row.deliveryCity].filter(Boolean).join(" · "),
      action: canOrder ? () => navigation.navigate("RepRetailerDetail", { retailerId: row.id }) : undefined,
    })),
    orders: (data?.orders ?? []).map(row => ({
      id: row.id, title: `${formatOrderRef(row)} · ${row.retailer.name}`,
      detail: `${inr(Number(row.orderTotal))} · ${row.status.replace(/_/g, " ")}`,
      action: canOrder ? () => navigation.navigate("OrderDetail", { orderId: row.id }) : undefined,
    })),
    issues: (data?.issues ?? []).map(row => ({
      id: row.id, title: `${row.retailer.name} · ${row.status.replace(/_/g, " ")}`,
      detail: `${row.raisedBy?.name ?? "Retailer"}\n${row.description}`,
    })),
    feedback: (data?.feedback ?? []).map(row => ({
      id: row.id, title: `${row.retailer.name} · ${row.salesRep.name}`, detail: row.description,
    })),
  };

  return <AppScreen>
    <View style={styles.tabs}>
      {sections.map(([key, label]) => <Pressable key={key} accessibilityRole="tab"
        accessibilityState={{ selected: section === key }} onPress={() => setSection(key)}
        style={[styles.tab, section === key && styles.selected]}>
        <Text style={styles.tabText}>{label}</Text>
      </Pressable>)}
    </View>
    <FlatList
      contentContainerStyle={styles.content}
      data={rows[section]}
      keyExtractor={item => item.id}
      refreshing={loading && Boolean(data)}
      onRefresh={() => void load()}
      ListHeaderComponent={failed ? <ErrorState title="Could not load team activity" actionLabel="Retry" onAction={() => void load()} /> : null}
      ListEmptyComponent={loading ? <ActivityIndicator color={colors.primary} /> : failed ? null : <Text style={styles.detail}>Nothing to show for this team yet.</Text>}
      ListFooterComponent={section === "feedback" && data?.nextCursor
        ? <SecondaryButton label="Load more feedback" disabled={loading} onPress={() => void load(data.nextCursor!)} />
        : null}
      renderItem={({ item }) => <Surface>
        <Text style={styles.title}>{item.title}</Text>
        {item.detail ? <Text style={styles.detail}>{item.detail}</Text> : null}
        {item.action ? <SecondaryButton label={section === "retailers" ? "Open retailer" : "Open order"} onPress={item.action} /> : null}
      </Surface>}
    />
  </AppScreen>;
}

const styles = StyleSheet.create({
  tabs: { padding: spacing.lg, flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  tab: { minHeight: 44, justifyContent: "center", borderRadius: 12, paddingHorizontal: spacing.lg, backgroundColor: colors.surfaceSecondary },
  selected: { backgroundColor: colors.blueSoft },
  tabText: { color: colors.ink, fontWeight: "700", fontSize: 13 },
  content: { padding: spacing.lg, gap: spacing.sm, paddingBottom: 40 },
  title: { color: colors.ink, fontWeight: "700", fontSize: 16 },
  detail: { color: colors.inkMuted, lineHeight: 21, marginTop: spacing.xs },
});
