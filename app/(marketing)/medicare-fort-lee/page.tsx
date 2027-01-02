import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('fort-lee')!;

export const metadata = gatedLocationMetadata('fort-lee');

export default function MedicareFortLeePage() {
  return <LocationLandingPage location={location} />;
}
