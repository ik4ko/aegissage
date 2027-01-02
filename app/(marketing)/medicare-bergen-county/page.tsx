import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('bergen-county')!;

export const metadata = gatedLocationMetadata('bergen-county');

export default function MedicareBergenCountyPage() {
  return <LocationLandingPage location={location} />;
}
