import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('paramus')!;

export const metadata = gatedLocationMetadata('paramus');

export default function MedicareParamusPage() {
  return <LocationLandingPage location={location} />;
}
