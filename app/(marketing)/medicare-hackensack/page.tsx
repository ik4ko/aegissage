import { LocationLandingPage } from '@/components/marketing/location-landing';
import { getLocationLanding } from '@/lib/locations';
import { gatedLocationMetadata } from '@/lib/seo-gate-pages';

const location = getLocationLanding('hackensack')!;

export const metadata = gatedLocationMetadata('hackensack');

export default function MedicareHackensackPage() {
  return <LocationLandingPage location={location} />;
}
