import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('new-jersey')!;

export const metadata = gatedLocationMetadata('new-jersey');

export default function MedicareNewJerseyPage() {
  return <LocationLandingPage location={location} />;
}
