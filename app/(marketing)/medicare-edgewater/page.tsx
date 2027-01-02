import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('edgewater')!;

export const metadata = gatedLocationMetadata('edgewater');

export default function MedicareEdgewaterPage() {
  return <LocationLandingPage location={location} />;
}
