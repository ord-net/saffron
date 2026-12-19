export type CollectionSlug = 'taproot-wizards' | 'omb' | 'nodemonkes' | 'bitcoin-puppets'

export type CollectionInfo = {
  slug: CollectionSlug
  name: string
  floor: number // estimated floor price in SATS
}

export type Inscription = {
  file: string
  number: number
  type: string
  sats: number
  pixels: boolean // drawn in a few pixels, which a browser must not smooth
  id: string
  collection: CollectionSlug
}

export const collectionCatalog: Record<CollectionSlug, CollectionInfo> = {
  'taproot-wizards': {
    slug: 'taproot-wizards',
    name: 'Taproot Wizards',
    floor: 21500000,
  },
  omb: {
    slug: 'omb',
    name: 'Ordinal Maxi Biz',
    floor: 6800000,
  },
  nodemonkes: {
    slug: 'nodemonkes',
    name: 'NodeMonkes',
    floor: 5200000,
  },
  'bitcoin-puppets': {
    slug: 'bitcoin-puppets',
    name: 'Bitcoin Puppets',
    floor: 3900000,
  },
}

// Real inscriptions, with their own numbers, ids and postage.
export const inscriptions: Inscription[] = [
  {
    file: 'wizard-1.webp',
    number: 11302163,
    type: 'image/webp',
    sats: 546,
    pixels: true,
    id: '30a522e76569be8ec88bcfc60a6e81cdba2d0ce7dbc3afce06f39cae7ae5e10ci0',
    collection: 'taproot-wizards',
  },
  {
    file: 'omb-red.webp',
    number: 89945,
    type: 'image/jpeg',
    sats: 8335,
    pixels: false,
    id: 'f9ccead93698e4124b0a04b46857a9ee49a326340f37187729627ab895119340i0',
    collection: 'omb',
  },
  {
    file: 'nodemonke-1.png',
    number: 83522,
    type: 'image/png',
    sats: 9334,
    pixels: true,
    id: '8e530337416ff4b7ea893bb7d0376a4e79004726336213b9a50da56a9a2f0101i0',
    collection: 'nodemonkes',
  },
  {
    file: 'puppet-4532.webp',
    number: 53120432,
    type: 'image/webp',
    sats: 10000,
    pixels: false,
    id: '00074092fbff932b63a0ec9bf56d4cd5ec74366efe829e14b2e6ea60337704b9i0',
    collection: 'bitcoin-puppets',
  },
  {
    file: 'nodemonke-2.png',
    number: 83523,
    type: 'image/png',
    sats: 330,
    pixels: true,
    id: '9c904f80f2ff26088039c7aba6744d18c4cedfad64fc64a11d78d6e1164b0701i0',
    collection: 'nodemonkes',
  },
  {
    file: 'wizard-2.webp',
    number: 11302282,
    type: 'image/webp',
    sats: 546,
    pixels: true,
    id: 'f1a2f1319ece339809b41eb1d3fb547c3af7bb14cda5a29a79a0ea559fafdb2ci0',
    collection: 'taproot-wizards',
  },
  {
    file: 'puppet-1866.webp',
    number: 53161416,
    type: 'image/webp',
    sats: 10000,
    pixels: false,
    id: '0007ac774a0eea6734b7a5528b0353da1a1cca8826d128ebb819335343a5b7c6i0',
    collection: 'bitcoin-puppets',
  },
  {
    file: 'omb-blue.webp',
    number: 965232,
    type: 'image/jpeg',
    sats: 10000,
    pixels: false,
    id: '97ff90bd5d369e3078f3cf03301b04122ebd7a51bf1e32c23e6271faf4eca576i0',
    collection: 'omb',
  },
]

export function picture({ file, number, pixels }: Inscription): string {
  return `<img src="assets/inscriptions/${file}" alt="Inscription #${number}" loading="lazy" decoding="async"${pixels ? ' class="pixels"' : ''}>`
}
