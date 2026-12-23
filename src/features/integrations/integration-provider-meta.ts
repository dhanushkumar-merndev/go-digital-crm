import { Bot, Cable, Globe, Link2, Megaphone, MessageCircle, PhoneCall } from 'lucide-react';

export type ProviderCategory = 'LEADS' | 'MESSAGING' | 'ADS_SOCIAL' | 'AI_VOICE';

export const providerCategoryLabels: Record<ProviderCategory, string> = {
  LEADS: 'Lead sources',
  MESSAGING: 'WhatsApp, SMS and email',
  ADS_SOCIAL: 'Ads and social',
  AI_VOICE: 'AI and calling',
};

const providerMeta: Record<
  string,
  { category: ProviderCategory; summary: string; icon: typeof Cable }
> = {
  meta: { category: 'LEADS', summary: 'Lead Ads forms & page publishing', icon: Megaphone },
  voice_ai: { category: 'AI_VOICE', summary: 'AI agent phone calls', icon: PhoneCall },
  google_ads: { category: 'ADS_SOCIAL', summary: 'Ad spend & Google lead forms', icon: Megaphone },
  google_business_profile: {
    category: 'ADS_SOCIAL',
    summary: 'Google reviews & post publishing',
    icon: Globe,
  },
  linkedin: { category: 'ADS_SOCIAL', summary: 'Company page posts', icon: Globe },
  youtube: { category: 'ADS_SOCIAL', summary: 'Video publishing & analytics', icon: Globe },
  x: { category: 'ADS_SOCIAL', summary: 'X post publishing', icon: Globe },
  whatsapp_cloud: {
    category: 'MESSAGING',
    summary: 'Official WhatsApp chat & templates',
    icon: MessageCircle,
  },
  whatsapp_personal_baileys: {
    category: 'MESSAGING',
    summary: 'Staff personal WhatsApp sync',
    icon: MessageCircle,
  },
  indiamart: { category: 'LEADS', summary: 'Seller enquiries to CRM leads', icon: Link2 },
  carwale: { category: 'LEADS', summary: 'CarWale portal enquiries', icon: Link2 },
  cardekho: { category: 'LEADS', summary: 'CarDekho portal enquiries', icon: Link2 },
  justdial: { category: 'LEADS', summary: 'Justdial enquiries', icon: Link2 },
  website: { category: 'LEADS', summary: 'Web lead forms & live chat widget', icon: Globe },
  openrouter: { category: 'AI_VOICE', summary: 'Text, image & call analysis', icon: Bot },
  google_ai: { category: 'AI_VOICE', summary: 'Gemini text & poster generation', icon: Bot },
  groq: { category: 'AI_VOICE', summary: 'Fast audio transcription & AI', icon: Bot },
  telecmi: { category: 'AI_VOICE', summary: 'IVR calling & call recordings', icon: PhoneCall },
  msg91: { category: 'MESSAGING', summary: 'DLT SMS campaigns & alerts', icon: MessageCircle },
  digitaladd: { category: 'MESSAGING', summary: 'DLT SMS gateway', icon: MessageCircle },
  brevo: { category: 'MESSAGING', summary: 'Transactional & bulk email', icon: MessageCircle },
  meta_ads: { category: 'ADS_SOCIAL', summary: 'Ad spend & campaign metrics', icon: Megaphone },
};

export function metaForProvider(key: string) {
  return (
    providerMeta[key] ?? {
      category: 'LEADS' as ProviderCategory,
      summary: 'External CRM integration',
      icon: Cable,
    }
  );
}

export function maskIdentifier(value: string | null) {
  if (!value) return 'Account pending';
  if (value.length < 9) return 'Configured';
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}
