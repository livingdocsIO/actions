import {expect, test} from '@playwright/test'

test.describe('checkout', () => {
  test('pays with a saved card', async ({page}) => {
    await page.setContent('<button>Pay</button>')
    console.log('hello from the test')
    await page.getByRole('button').click()
    await expect(page.getByText('Thanks')).toBeVisible({timeout: 1000})
  })

  test('shows the cart', async ({page}) => {
    await page.setContent('<p>cart</p>')
    await expect(page.getByText('cart')).toBeVisible()
  })
})
