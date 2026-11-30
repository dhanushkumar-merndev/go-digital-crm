import type { MetadataRoute } from 'next';

/** Lets the CRM be added to a phone's home screen; iPhone and iPad only allow browser
 * push from a home-screen app (iOS 16.4 or later). */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Go Digital Marketing CRM',
    short_name: 'Go Digital CRM',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#ffffff',
    icons: [{ src: '/icon.png', sizes: '256x256', type: 'image/png' }],
  };
}
