import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('cliffside-park')!;

export const metadata = gatedLocationMetadata('cliffside-park');

export default function MedicareCliffsideParkPage() {
  return <LocationLandingPage location={location} />;
}
