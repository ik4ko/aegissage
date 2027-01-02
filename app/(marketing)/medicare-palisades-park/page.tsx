import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('palisades-park')!;

export const metadata = gatedLocationMetadata('palisades-park');

export default function MedicarePalisadesParkPage() {
  return <LocationLandingPage location={location} />;
}
