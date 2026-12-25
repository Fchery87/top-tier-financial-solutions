import { CreditorAddressBook } from '@/components/workspace/settings/CreditorAddressBook';
import { SecondaryBureauAddresses } from '@/components/workspace/settings/SecondaryBureauAddresses';
import { getAllSecondaryBureaus } from '@/lib/secondary-bureaus';

export default function CreditorAddressesPage() {
  const secondaryBureaus = getAllSecondaryBureaus();

  return (
    <div className="space-y-8">
      <CreditorAddressBook />
      <SecondaryBureauAddresses bureaus={secondaryBureaus} />
    </div>
  );
}
