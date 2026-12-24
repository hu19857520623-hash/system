import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import * as bcrypt from 'bcryptjs'
import { UsersService } from './users.service'

jest.mock('bcryptjs', () => ({ hash: jest.fn().mockResolvedValue('hashed-password') }))

describe('UsersService security & create', () => {
  const create = jest.fn()
  const findUnique = jest.fn()
  const update = jest.fn()
  const del = jest.fn()
  const count = jest.fn()
  const service = new UsersService(
    { sysUser: { create, findUnique, update, delete: del, count } } as any,
    { setUserPermissions: jest.fn() } as any,
  )
  const dto = {
    username: 'huangyuhan',
    password: '123456',
    realName: '黄钰涵',
    roleCode: 'purchaser',
  }

  beforeEach(() => {
    create.mockReset()
    findUnique.mockReset()
    update.mockReset()
    del.mockReset()
    count.mockReset()
    jest.mocked(bcrypt.hash).mockClear()
  })

  it('returns a clear conflict when the username unique constraint is violated', async () => {
    create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the constraint: `sys_user_username_key`',
      { code: 'P2002', clientVersion: '5.20.0', meta: { target: 'sys_user_username_key' } },
    ))

    const result = service.create(dto)
    await expect(result).rejects.toThrow(ConflictException)
    await expect(result).rejects.toThrow('登录名已存在')
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('preserves unrelated database errors', async () => {
    const error = new Error('database unavailable')
    create.mockRejectedValue(error)

    await expect(service.create(dto)).rejects.toBe(error)
  })

  it('blocks non-admin from creating or escalating to admin or modifying existing admin', async () => {
    const opsActor = { userId: 20, roleCode: 'ops_manager' }
    await expect(service.create({ ...dto, roleCode: 'admin' }, opsActor)).rejects.toThrow(ForbiddenException)

    findUnique.mockResolvedValue({ id: 20n, roleCode: 'ops_manager', status: 1 })
    await expect(service.update(20, { roleCode: 'admin' }, opsActor)).rejects.toThrow(ForbiddenException)

    findUnique.mockResolvedValue({ id: 1n, roleCode: 'admin', status: 1 })
    await expect(service.update(1, { password: 'hacked' }, opsActor)).rejects.toThrow(ForbiddenException)
    await expect(service.remove(1, opsActor)).rejects.toThrow(ForbiddenException)
  })

  it('blocks self-role-change, self-delete, and deleting the last active admin', async () => {
    const adminActor = { userId: 1, roleCode: 'admin' }
    findUnique.mockResolvedValue({ id: 1n, roleCode: 'admin', status: 1 })
    await expect(service.update(1, { roleCode: 'ops' }, adminActor)).rejects.toThrow(ForbiddenException)
    await expect(service.remove(1, adminActor)).rejects.toThrow(ForbiddenException)

    findUnique.mockResolvedValue({ id: 2n, roleCode: 'admin', status: 1 })
    count.mockResolvedValue(1)
    await expect(service.remove(2, adminActor)).rejects.toThrow(BadRequestException)
  })
})
