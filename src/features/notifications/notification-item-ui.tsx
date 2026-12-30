import { Bell, CalendarClock, PhoneCall, UserRoundPlus } from 'lucide-react';

export function notificationVisual(eventType: string, resourceType: string | null) {
  const normalized = eventType.toLowerCase();
  if (resourceType === 'followup' || normalized.includes('followup')) {
    return {
      icon: CalendarClock,
      chipClass: 'bg-amber-50 text-amber-600',
    };
  }
  if (normalized.includes('call')) {
    return {
      icon: PhoneCall,
      chipClass: 'bg-blue-50 text-blue-600',
    };
  }
  if (resourceType === 'lead' || normalized.includes('lead')) {
    return {
      icon: UserRoundPlus,
      chipClass: 'bg-blue-50 text-blue-600',
    };
  }
  return {
    icon: Bell,
    chipClass: 'bg-slate-100 text-slate-600',
  };
}

export function notificationResourceLabel(resourceType: string | null) {
  if (resourceType === 'followup') return 'Open follow-up';
  if (resourceType === 'lead') return 'Open lead';
  if (resourceType === 'master_data_request') return 'Open requests';
  if (resourceType === 'stock_order') return 'Open orders';
  if (resourceType === 'support_ticket') return 'Open ticket';
  // Desk cases, bills and alerts open their own page, not a customer.
  return resourceType === 'customer' ? 'Open customer' : 'Open';
}
