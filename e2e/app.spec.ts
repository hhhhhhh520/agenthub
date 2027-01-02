import { test, expect } from "@playwright/test"

test.describe("工作区首页", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector("h1")
    // 首次出厂库会自动弹出 SetupWizard，先按 Escape 关闭以免遮挡首页交互
    const setupDialog = page.getByRole("dialog", { name: /欢迎使用|配置|引导/ })
    if (await setupDialog.isVisible({ timeout: 800 }).catch(() => false)) {
      await page.keyboard.press("Escape")
      await expect(setupDialog).not.toBeVisible()
    }
  })

  test("页面标题和描述正确", async ({ page }) => {
    await expect(page).toHaveTitle("AgentHub")
    await expect(page.locator("h1")).toHaveText("工作区")
    await expect(page.locator("p.text-sm.text-muted-foreground").first()).toHaveText(
      "概览你的项目和智能体活动"
    )
  })

  test("统计卡片显示会话和智能体数量", async ({ page }) => {
    // 使用统计卡片网格容器（排除侧边栏）
    const grid = page.locator("div.grid.grid-cols-1.sm\\:grid-cols-2").first()
    await expect(grid).toBeVisible()

    // 活跃会话卡片
    const sessionCard = grid.locator("a[href='/chat']").first()
    await expect(sessionCard).toBeVisible()
    await expect(sessionCard.locator("p.text-xs")).toHaveText("活跃会话")

    // 可用智能体卡片
    const agentCard = grid.locator("a[href='/agents']").first()
    await expect(agentCard).toBeVisible()
    await expect(agentCard.locator("p.text-xs")).toHaveText("可用智能体")
  })

  test("创建群聊按钮可点击", async ({ page }) => {
    const btn = page.locator("button", { hasText: "创建群聊" }).first()
    await expect(btn).toBeVisible()
    await btn.click()
    await expect(page.getByRole("dialog")).toBeVisible()
  })

  test("进入聊天按钮链接正确", async ({ page }) => {
    const link = page.locator("a[href='/chat']", { hasText: "进入聊天" })
    await expect(link).toBeVisible()
    await expect(link).toHaveAttribute("href", "/chat")
  })

  test("搜索会话功能", async ({ page }) => {
    const searchInput = page.locator("input[placeholder='搜索标题、项目、成员...']")
    await expect(searchInput).toBeVisible()
    await searchInput.fill("不存在的会话名称xyz")
    await expect(page.getByRole("button", { name: "清空搜索" })).toBeVisible()
    // 有会话时展示“没有匹配的会话”，空出厂库展示“暂无会话”
    await expect(page.getByText(/没有匹配的会话|暂无会话/).first()).toBeVisible()
  })

  test("侧边栏导航存在", async ({ page }) => {
    // 侧边栏使用 data-sidebar="sidebar" 作为最外层容器
    const sidebar = page.locator("[data-sidebar='sidebar']")
    await expect(sidebar).toBeVisible()
    // 侧边栏内应有当前主导航链接（已收口为 4 项）
    await expect(sidebar.getByRole("link", { name: "工作区" })).toBeVisible()
    await expect(sidebar.getByRole("link", { name: "智能体" })).toBeVisible()
    await expect(sidebar.getByRole("link", { name: "运行统计" })).toBeVisible()
    await expect(sidebar.getByRole("link", { name: "团队协作" })).toBeVisible()
  })
})

test.describe("聊天页面", () => {
  test("页面可访问", async ({ page }) => {
    await page.goto("/chat")
    await page.waitForSelector("body")
    await expect(page).toHaveURL(/\/chat/)
  })
})

test.describe("项目页面", () => {
  test("旧 /projects 书签自动重定向至工作区首页", async ({ page }) => {
    await page.goto("/projects")
    await page.waitForSelector("h1")
    await expect(page).toHaveURL(/\/$/)
    await expect(page.locator("h1")).toHaveText("工作区")
  })
})

test.describe("智能体页面", () => {
  test("页面可访问", async ({ page }) => {
    await page.goto("/agents")
    await page.waitForSelector("body")
    await expect(page).toHaveURL(/\/agents/)
  })
})

test.describe("API 端点", () => {
  test("GET /api/agents 返回数组", async ({ request }) => {
    const response = await request.get("/api/agents")
    expect(response.ok()).toBeTruthy()
    const data = await response.json()
    expect(Array.isArray(data)).toBeTruthy()
  })

  test("GET /api/sessions 返回数组", async ({ request }) => {
    const response = await request.get("/api/sessions")
    expect(response.ok()).toBeTruthy()
    const data = await response.json()
    expect(Array.isArray(data)).toBeTruthy()
  })

  test("GET /api/config 返回配置", async ({ request }) => {
    const response = await request.get("/api/config?key=setupCompleted")
    expect(response.ok()).toBeTruthy()
    const data = await response.json()
    expect(data).toHaveProperty("value")
  })
})

test.describe("创建群聊流程", () => {
  test("打开和关闭创建群聊弹窗", async ({ page }) => {
    await page.goto("/")
    await page.waitForSelector("h1")
    const setupDialog = page.getByRole("dialog", { name: /欢迎使用|配置|引导/ })
    if (await setupDialog.isVisible({ timeout: 800 }).catch(() => false)) {
      await page.keyboard.press("Escape")
      await expect(setupDialog).not.toBeVisible()
    }

    // 点击创建群聊
    await page.locator("button", { hasText: "创建群聊" }).first().click()
    const dialog = page.getByRole("dialog")
    await expect(dialog).toBeVisible()

    // 点击 backdrop 关闭
    await page.mouse.click(10, 10)
    await expect(dialog).not.toBeVisible()
  })
})
