import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('fair-lawn')!;

export const metadata = gatedLocationMetadata('fair-lawn');

export default function MedicareFairLawnPage() {
  return <LocationLandingPage location={location} />;
}
