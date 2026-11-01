import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  console.log('Seeding the database...');

  // 1. Create a category
  const category = await prisma.category.upsert({
    where: { slug: 'electronics' },
    update: {},
    create: {
      name: 'Electronics',
      slug: 'electronics',
    },
  });

  // 2. Create some products
  const product1 = await prisma.product.upsert({
    where: { slug: 'target-returns-electronics-pallet' },
    update: {},
    create: {
      name: 'Target Returns Electronics Pallet',
      slug: 'target-returns-electronics-pallet',
      description: 'Mixed electronics returns from Target. Untested.',
      price: 550.00,
      stock: 1,
      categoryId: category.id,
      media: {
        create: [
          { url: 'https://images.unsplash.com/photo-1555529771-835f59fc5efe?q=80&w=800&auto=format&fit=crop', position: 0 }
        ]
      },
      variants: {
        create: [
          {
            sku: 'TR-ELEC-001',
            price: 550.00,
            stock: 1,
            inventory: {
              create: {
                quantity: 1,
                reserved: 0
              }
            }
          }
        ]
      }
    },
  });

  const product2 = await prisma.product.upsert({
    where: { slug: 'amazon-overstock-home-appliance' },
    update: {},
    create: {
      name: 'Amazon Overstock Home Appliance Lot',
      slug: 'amazon-overstock-home-appliance',
      description: 'Brand new home appliances with box damage. 2 pallets.',
      price: 1200.00,
      stock: 2,
      categoryId: category.id,
      media: {
        create: [
          { url: 'https://images.unsplash.com/photo-1583847268964-b28e5f884f67?q=80&w=800&auto=format&fit=crop', position: 0 }
        ]
      },
      variants: {
        create: [
          {
            sku: 'AMZ-HA-001',
            price: 1200.00,
            stock: 2,
            inventory: {
              create: {
                quantity: 2,
                reserved: 0
              }
            }
          }
        ]
      }
    },
  });

  // 3. Create default freight shipping methods
  const shippingMethods = [
    {
      code: 'ltl_standard',
      name: 'Standard LTL Freight (Commercial Dock / Curbside)',
      badge: 'MOST POPULAR',
      description: '3–5 Business Days • Scheduled delivery appointment included',
      estimatedTransit: '3–5 Business Days',
      pricingType: 'fixed' as const,
      rate: 150.0,
      sortOrder: 1,
    },
    {
      code: 'ltl_priority',
      name: 'Priority Guaranteed Freight (Dedicated Dispatch)',
      badge: 'EXPEDITED FREIGHT',
      description: '1–2 Business Days • Dedicated hot-shot driver & zero transfer hubs',
      estimatedTransit: '1–2 Business Days',
      pricingType: 'fixed' as const,
      rate: 295.0,
      sortOrder: 2,
    },
    {
      code: 'local_pickup',
      name: 'Central Terminal Local Pickup (Will-Call Dock)',
      badge: 'FREE PICKUP',
      description: 'Ready in 24 Hours • Dallas Central Hub (Bay 4) • Bring Box Truck or Flatbed',
      estimatedTransit: 'Ready in 24 Hours',
      pricingType: 'fixed' as const,
      rate: 0.0,
      sortOrder: 3,
    },
  ];

  for (const sm of shippingMethods) {
    await prisma.shippingMethod.upsert({
      where: { code: sm.code },
      update: {},
      create: sm,
    });
  }

  console.log('Seeding complete!', { category, product1, product2, shippingMethodsCount: shippingMethods.length });
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
