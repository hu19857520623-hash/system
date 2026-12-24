import { PermissionsService } from './permissions.service'

describe('PermissionsService empty custom permissions', () => {
  it('persists an empty custom permission set without falling back to default role permissions', async () => {
    let stored: Array<{ userId: bigint; permCode: string }> = []
    const tx = {
      sysUserPermission: {
        deleteMany: jest.fn(async () => {
          stored = []
          return { count: 0 }
        }),
        createMany: jest.fn(async ({ data }: { data: Array<{ userId: bigint; permCode: string }> }) => {
          stored = [...data]
          return { count: data.length }
        }),
      },
    }
    const prisma = {
      $transaction: jest.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
      sysUserPermission: {
        findMany: jest.fn(async () => stored.map((r) => ({ permCode: r.permCode }))),
      },
      sysRolePermission: {
        findMany: jest.fn(async () => [{ permCode: 'pricing.view' }]),
      },
    }

    const service = new PermissionsService(prisma as any)
    const setRes = await service.setUserPermissions(9, [], 'ops')
    expect(setRes).toEqual({ userId: 9, permissions: [] })

    const effective = await service.getUserPermissions(9, 'ops')
    expect(effective).toEqual([])
    expect(prisma.sysRolePermission.findMany).not.toHaveBeenCalled()
  })
})
