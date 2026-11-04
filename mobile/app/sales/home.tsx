import { router, useFocusEffect } from 'expo-router';
import { setStatusBarStyle } from 'expo-status-bar';
import { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import Animated, { FadeInDown } from 'react-native-reanimated';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { Avatar, Card, ErrorState, SectionHeader, SkeletonList } from '@/components/ui/basics';
import { Icon, type IconName } from '@/components/ui/icon';
import { PressableScale } from '@/components/ui/pressable-scale';
import { RowIcon, RowPressable } from '@/components/ui/row';
import { SwipeRow } from '@/components/swipe-row';
import { useCallFlow, useWorkRefresh } from '@/features/call-flow/call-flow';
import {
  CallNext,
  KpiTiles,
  QuickActions,
  RecentLeadsStrip,
  TargetsCard,
  TodayHeader,
} from '@/features/today/today-parts';
import { openWhatsApp } from '@/lib/contact';
import { fetchMobileSalesDashboard, type MobileSalesDashboard } from '@/lib/sales-dashboard';
import { getTestDriveTrackingState } from '@/lib/test-drive-tracking';
import { fetchTodayTargets, type TodayTarget } from '@/lib/today-targets';
import { colors, font, radius, space } from '@/theme';

type ScheduleKind = MobileSalesDashboard['schedule'][number]['kind'];

const finishedStatus = new Set(['COMPLETED', 'DELIVERED', 'CANCELLED', 'NO_SHOW']);

function statusLabel(status: string) {
  const text = status.replaceAll('_', ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const scheduleLook: Record<ScheduleKind, { icon: IconName; label: string; tone: string }> = {
  FOLLOW_UP: { icon: 'alarm', label: 'Follow-up', tone: colors.warning },
  SHOWROOM_VISIT: { icon: 'storefront', label: 'Visit', tone: '#4338ca' },
  TEST_DRIVE: { icon: 'car-sport', label: 'Test drive', tone: colors.violetStrong },
  DELIVERY: { icon: 'gift', label: 'Delivery', tone: colors.success },
};

function clock(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit' }).format(date);
}

export default function Home() {
  const { call } = useCallFlow();
  const insets = useSafeAreaInsets();
  const [dashboard, setDashboard] = useState<MobileSalesDashboard>();
  const [error, setError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [version, setVersion] = useState(0);
  const [driveActive, setDriveActive] = useState(false);
  const [targets, setTargets] = useState<TodayTarget[]>();
  const load = useCallback(async () => {
    setError(false);
    void fetchTodayTargets('sales')
      .then(setTargets)
      .catch(() => setTargets(undefined));
    try {
      setDashboard(await fetchMobileSalesDashboard());
    } catch {
      setError(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useWorkRefresh(() => void load());
  // The hero band is blue, so the clock and battery read white while Today is open.
  useFocusEffect(
    useCallback(() => {
      setStatusBarStyle('light');
      return () => setStatusBarStyle('dark');
    }, []),
  );
  useFocusEffect(
    useCallback(() => {
      void getTestDriveTrackingState()
        .then((state) => setDriveActive(Boolean(state)))
        .catch(() => setDriveActive(false));
    }, []),
  );
  const refresh = async () => {
    setRefreshing(true);
    setVersion((current) => current + 1);
    await load();
    setRefreshing(false);
  };
  const target = Math.min(100, Math.max(0, dashboard?.metrics.targetAchievement ?? 0));
  return (
    <SafeAreaView style={styles.safe} edges={['left', 'right']}>
      <ScrollView
        contentContainerStyle={styles.scroll}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void refresh()}
            colors={[colors.primary]}
            progressViewOffset={insets.top}
          />
        }
      >
        <View style={[styles.hero, { paddingTop: insets.top + space.md }]}>
          {/* Two soft discs give the band depth without an image asset. */}
          <View style={[styles.disc, styles.discLarge]} />
          <View style={[styles.disc, styles.discSmall]} />
          <TodayHeader role="sales" hero />
        </View>
        <View style={styles.content}>
          {driveActive ? (
            <Animated.View entering={FadeInDown.duration(220)}>
              <PressableScale onPress={() => router.push('/sales/test-drives')} style={styles.live}>
                <View style={styles.liveDot} />
                <View style={styles.grow}>
                  <Text style={styles.liveTitle}>Test drive in progress</Text>
                  <Text style={styles.liveText}>GPS is recording on this phone</Text>
                </View>
                <Icon name="chevron-forward" size={20} color="#fff" />
              </PressableScale>
            </Animated.View>
          ) : null}
          {error && !dashboard ? (
            <ErrorState title="Today could not load" onRetry={() => void load()} />
          ) : null}
          {!dashboard && !error ? <SkeletonList rows={3} /> : null}
          <TargetsCard items={targets} />
          <QuickActions
            items={[
              { label: 'Add lead', icon: 'add', tone: '#2563eb', href: '/new-lead' },
              {
                label: 'Test drive',
                icon: 'car-sport',
                tone: '#7c3aed',
                href: '/sales/test-drives',
              },
              { label: 'Schedule', icon: 'calendar', tone: '#f97316', href: '/sales/schedule' },
              { label: 'Stock', icon: 'cube', tone: '#0891b2', href: '/sales/stock-check' },
              { label: 'Calls', icon: 'call', tone: colors.success, href: '/sales/calls' },
            ]}
          />
          {dashboard ? (
            <>
              {/* A month with no target configured reads 0%; show the count instead. */}
              <Card style={styles.target}>
                <View style={styles.targetTop}>
                  <Text style={styles.targetLabel}>
                    {target > 0 ? 'Booking target' : 'Bookings this month'}
                  </Text>
                  <Text style={styles.targetValue}>
                    {target > 0 ? `${Math.round(target)}%` : dashboard.metrics.bookingsMonth}
                  </Text>
                </View>
                {target > 0 ? (
                  <>
                    <View style={styles.track}>
                      <View style={[styles.fill, { width: `${target}%` }]} />
                    </View>
                    <Text style={styles.targetMeta}>
                      {dashboard.metrics.bookingsMonth} bookings this month
                    </Text>
                  </>
                ) : null}
              </Card>
              <View style={styles.section}>
                <SectionHeader
                  title="Today snapshot"
                  action="My leads"
                  onAction={() => router.push('/sales/my-leads')}
                />
                <KpiTiles
                  items={[
                    {
                      label: 'New leads',
                      value: dashboard.metrics.leadsAssignedToday,
                      icon: 'people',
                      tone: '#2563eb',
                      hint: 'Assigned today',
                      href: '/sales/my-leads',
                    },
                    {
                      label: 'Follow-ups',
                      value: dashboard.metrics.followupsToday,
                      icon: 'alarm',
                      tone: '#ea580c',
                      hint: 'Due today',
                      href: '/sales/schedule',
                    },
                    {
                      label: 'Test drives',
                      value: dashboard.metrics.testDrivesToday,
                      icon: 'car-sport',
                      tone: '#7c3aed',
                      hint: 'Today',
                      href: { pathname: '/sales/schedule', params: { view: 'drives' } },
                    },
                    {
                      label: 'Hot leads',
                      value: dashboard.metrics.hotLeads,
                      icon: 'flame',
                      tone: '#e11d48',
                      hint: 'High priority',
                      href: '/sales/my-leads',
                    },
                  ]}
                />
              </View>
              {dashboard.schedule.length ? (
                <View style={styles.section}>
                  <SectionHeader
                    title="Upcoming"
                    action="View all"
                    onAction={() => router.push('/sales/schedule')}
                  />
                  <Card>
                    {dashboard.schedule.slice(0, 6).map((item, index) => {
                      const look = scheduleLook[item.kind];
                      // Earlier and finished items stay for context but step back
                      // visually; a drive completed early is not still up next.
                      const finished = finishedStatus.has(item.status);
                      const past = finished || new Date(item.scheduledAt).getTime() < Date.now();
                      const phone = item.phone;
                      const startCall = phone
                        ? () =>
                            call({
                              leadId: item.leadId,
                              phone,
                              name: item.customerName || 'Customer',
                            })
                        : undefined;
                      return (
                        // Swipe right to call, the same gesture as Call next.
                        <View
                          key={`${item.kind}:${item.id}`}
                          style={index > 0 ? styles.divider : undefined}
                        >
                          <SwipeRow
                            left={
                              startCall
                                ? {
                                    label: 'Call',
                                    icon: 'call',
                                    color: colors.success,
                                    onTrigger: startCall,
                                  }
                                : undefined
                            }
                          >
                            {/* Faded past rows sit on a solid layer, so the Call panel stays hidden until a swipe. */}
                            <View style={styles.opaque}>
                              <RowPressable
                                disabled={!item.leadId}
                                onPress={() =>
                                  item.leadId &&
                                  router.push({
                                    pathname: '/lead/[id]',
                                    params: { id: item.leadId },
                                  })
                                }
                                style={past ? styles.past : undefined}
                              >
                                <Avatar
                                  name={item.customerName || look.label}
                                  tone={{ fg: look.tone, bg: `${look.tone}1a` }}
                                  size={40}
                                />
                                <View style={styles.grow}>
                                  <Text style={styles.slotName} numberOfLines={1}>
                                    {item.customerName || look.label}
                                  </Text>
                                  <Text style={styles.slotMeta} numberOfLines={1}>
                                    {[item.detail, finished ? statusLabel(item.status) : null]
                                      .filter(Boolean)
                                      .join(' · ') || look.label}
                                  </Text>
                                  <View style={styles.slotFoot}>
                                    <View
                                      style={[
                                        styles.kindPill,
                                        { backgroundColor: `${look.tone}1a` },
                                      ]}
                                    >
                                      <Icon name={look.icon} size={11} color={look.tone} />
                                      <Text style={[styles.kindText, { color: look.tone }]}>
                                        {look.label}
                                      </Text>
                                    </View>
                                    <Text style={styles.slotTime}>{clock(item.scheduledAt)}</Text>
                                  </View>
                                </View>
                                {startCall && phone ? (
                                  <>
                                    <RowIcon
                                      icon="call"
                                      label={`Call ${item.customerName || 'customer'}`}
                                      color={colors.success}
                                      onPress={startCall}
                                    />
                                    <RowIcon
                                      icon="logo-whatsapp"
                                      label={`WhatsApp ${item.customerName || 'customer'}`}
                                      color={colors.whatsapp}
                                      onPress={() => void openWhatsApp(phone)}
                                    />
                                  </>
                                ) : null}
                              </RowPressable>
                            </View>
                          </SwipeRow>
                        </View>
                      );
                    })}
                  </Card>
                </View>
              ) : null}
            </>
          ) : null}
          <CallNext key={version} followupsHref="/sales/schedule" />
          {dashboard ? (
            <RecentLeadsStrip
              href="/sales/my-leads"
              leads={dashboard.recentLeads.slice(0, 8).map((lead) => ({
                id: lead.id,
                name: lead.customerName,
                phone: lead.phone,
                model: lead.interestedModel,
                source: lead.source,
                stage: lead.lifecycleStatus,
                temperature: lead.temperature,
                nextFollowupAt: lead.nextFollowupAt,
              }))}
            />
          ) : null}
          <PressableScale
            scaleTo={0.98}
            onPress={() => router.push('/sales/test-drives')}
            style={styles.promo}
          >
            <View style={styles.promoIcon}>
              <Icon name="navigate" size={22} color={colors.onColor} />
            </View>
            <View style={styles.grow}>
              <Text style={styles.promoTitle}>Test drive GPS</Text>
              <Text style={styles.promoText}>Start a drive and record the route</Text>
            </View>
            <Icon name="arrow-forward" size={20} color={colors.onColor} />
          </PressableScale>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.background },
  scroll: { paddingBottom: 40 },
  hero: {
    paddingHorizontal: space.lg,
    paddingBottom: 64,
    borderBottomLeftRadius: 28,
    borderBottomRightRadius: 28,
    backgroundColor: '#1d4ed8',
    experimental_backgroundImage: 'linear-gradient(135deg, #1e3a8a 0%, #1d4ed8 45%, #4f46e5 100%)',
    overflow: 'hidden',
  },
  disc: { position: 'absolute', borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.07)' },
  discLarge: { width: 220, height: 220, top: -70, right: -60 },
  discSmall: { width: 120, height: 120, bottom: -50, left: -30 },
  // Pulled up over the hero, so the first card floats on the band.
  content: { marginTop: -44, paddingHorizontal: space.lg, gap: space.lg },
  grow: { flex: 1 },
  section: { gap: space.sm },
  live: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    padding: space.lg,
    borderRadius: radius.lg,
    backgroundColor: colors.violetStrong,
    experimental_backgroundImage: 'linear-gradient(120deg, #6d28d9 0%, #9333ea 100%)',
  },
  liveDot: { width: 12, height: 12, borderRadius: 6, backgroundColor: '#4ade80' },
  liveTitle: { color: colors.onColor, fontSize: font.body, fontWeight: '600' },
  liveText: { color: '#ede9fe', fontSize: font.small, marginTop: 2 },
  target: {
    padding: space.lg,
    gap: space.sm,
    borderWidth: 0,
    boxShadow: '0 4px 16px rgba(15, 23, 42, 0.06)',
  },
  targetTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  targetLabel: { color: colors.muted, fontSize: font.small, fontWeight: '500' },
  targetValue: { color: colors.text, fontSize: font.display, fontWeight: '700' },
  track: { height: 6, borderRadius: 3, backgroundColor: '#eef1f6', overflow: 'hidden' },
  fill: {
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.primary,
    experimental_backgroundImage: 'linear-gradient(90deg, #60a5fa 0%, #4f46e5 100%)',
  },
  targetMeta: { color: colors.muted, fontSize: font.label },
  past: { opacity: 0.5 },
  opaque: { backgroundColor: colors.card },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  slotTime: { color: colors.muted, fontSize: font.label, fontWeight: '600' },
  slotFoot: { flexDirection: 'row', alignItems: 'center', gap: space.sm, marginTop: 6 },
  kindPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: space.sm,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  kindText: { fontSize: font.caption, fontWeight: '600' },
  promo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    padding: space.lg,
    borderRadius: radius.lg + 4,
    backgroundColor: '#0f766e',
    experimental_backgroundImage: 'linear-gradient(120deg, #0891b2 0%, #2563eb 100%)',
  },
  promoIcon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.18)',
  },
  promoTitle: { color: colors.onColor, fontSize: font.body, fontWeight: '700' },
  promoText: { color: '#e0f2fe', fontSize: font.small, marginTop: 2 },
  slotName: { color: colors.text, fontSize: font.body, fontWeight: '600' },
  slotMeta: { color: colors.muted, fontSize: font.small, marginTop: 2 },
});
