import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('queens')!;

export const metadata = gatedLocationMetadata('queens');

export default function MedicareQueensPage() {
  return <LocationLandingPage location={location} />;
}
