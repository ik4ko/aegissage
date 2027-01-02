import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('brooklyn')!;

export const metadata = gatedLocationMetadata('brooklyn');

export default function MedicareBrooklynPage() {
  return <LocationLandingPage location={location} />;
}
