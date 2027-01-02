import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('philadelphia')!;

export const metadata = gatedLocationMetadata('philadelphia');

export default function MedicarePhiladelphiaPage() {
  return <LocationLandingPage location={location} />;
}
