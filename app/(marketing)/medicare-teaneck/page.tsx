import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('teaneck')!;

export const metadata = gatedLocationMetadata('teaneck');

export default function MedicareTeaneckPage() {
  return <LocationLandingPage location={location} />;
}
