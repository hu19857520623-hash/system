package com.takealot.pda.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class EcomVoidedBoxParseTest {
    @Test
    fun parsesOrderVoidedStructuredErrorWithSkuAndBoxCode() {
        val body = """
            {
              "code": 409,
              "message": "该入库单已作废，请联系仓库主管处理",
              "data": {
                "errorCode": "ORDER_VOIDED",
                "voided": true,
                "boxCode": "BX202612300001",
                "inboundNo": "RVAFU0028-261230-0001",
                "customerCode": "AFU0028",
                "warehouseCode": "WMS-JHB-01",
                "sku": "ABC-001",
                "forecastQty": 12,
                "workStatus": "voided"
              }
            }
        """.trimIndent()

        val thrown = runCatching { parseErpResponse(body, 409) }.exceptionOrNull()
        assertNotNull(thrown)
        val info = thrown!!.asVoidedBoxInfo()
        assertNotNull(info)
        assertEquals("BX202612300001", info!!.boxCode)
        assertEquals("RVAFU0028-261230-0001", info.inboundNo)
        assertEquals("AFU0028", info.customerCode)
        assertEquals("WMS-JHB-01", info.warehouseCode)
        assertEquals("ABC-001", info.sku)
        assertEquals(12, info.forecastQty)
    }

    @Test
    fun returnsNullForNonVoidedErrors() {
        val body = """{"code":400,"message":"该箱未收货","data":null}"""
        val thrown = runCatching { parseErpResponse(body, 400) }.exceptionOrNull()
        assertNotNull(thrown)
        assertNull(thrown!!.asVoidedBoxInfo())
    }
}
