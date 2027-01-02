import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('weehawken')!;

export const metadata = gatedLocationMetadata('weehawken');

export default function MedicareWeehawkenPage() {
  return <LocationLandingPage location={location} />;
}
